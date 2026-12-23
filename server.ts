import bcrypt from 'bcryptjs';
import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { z } from 'zod';
import {
  authenticate,
  requireRole,
  signAuthToken,
  type AuthenticatedRequest,
} from './server/auth.ts';
import { generateDriverRecommendations } from './server/gemini.ts';
import {
  calculateFare,
  loadDb,
  pushNotification,
  saveDb,
  toSafeUser,
  uid,
  UPLOADS_DIR,
} from './server/store.ts';
import type { BookingStatus, Coordinates, TripType, VehicleType } from './src/types/domain.ts';

const CITY_COORDS: Record<string, Coordinates> = {
  bengaluru: { lat: 12.9716, lng: 77.5946 },
  bangalore: { lat: 12.9716, lng: 77.5946 },
  mumbai: { lat: 19.076, lng: 72.8777 },
  chennai: { lat: 13.0827, lng: 80.2707 },
  hyderabad: { lat: 17.385, lng: 78.4867 },
  delhi: { lat: 28.6139, lng: 77.209 },
};

const vehicleTypeEnum = z.enum(['Sedan', 'SUV', 'Luxury', 'Hatchback', 'MUV', 'EV']);
const tripTypeEnum = z.enum(['one_way', 'round_trip', 'hourly', 'outstation', 'airport']);

const ALLOWED_DOC_MIMES: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'application/pdf': '.pdf',
};

function sanitizeCoords(city: string, jitter = 0.025): Coordinates {
  const base = CITY_COORDS[city.trim().toLowerCase()] || CITY_COORDS.bengaluru;
  return {
    lat: Number((base.lat + (Math.random() - 0.5) * jitter).toFixed(5)),
    lng: Number((base.lng + (Math.random() - 0.5) * jitter).toFixed(5)),
  };
}

function getDropCoords(city: string, pickup: Coordinates, estimatedKm: number): Coordinates {
  const delta = Math.min(0.18, Math.max(0.02, estimatedKm / 260));
  const base = CITY_COORDS[city.trim().toLowerCase()] || CITY_COORDS.bengaluru;
  const lat = pickup.lat + (pickup.lat > base.lat ? delta : -delta * 0.65);
  const lng = pickup.lng + delta * 0.72;
  return { lat: Number(lat.toFixed(5)), lng: Number(lng.toFixed(5)) };
}

function handleZodError(res: express.Response, err: unknown): boolean {
  if (err instanceof z.ZodError) {
    const first = err.issues[0];
    res.status(400).json({ error: first ? `${first.path.join('.') || 'input'}: ${first.message}` : 'Invalid input.' });
    return true;
  }
  return false;
}

async function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '4mb' }));

  // Ensure initial seed exists
  loadDb();

  // --- Health ---
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'drivernet-api' });
  });

  // --- Auth Routes ---
  const registerSchema = z.object({
    name: z.string().trim().min(2).max(80),
    email: z.string().trim().email().max(120),
    phone: z.string().trim().min(8).max(20),
    password: z.string().min(6).max(100),
    role: z.enum(['customer', 'driver']),
    city: z.string().trim().min(2).max(60),
    licenseNumber: z.string().trim().max(40).optional(),
    experienceYears: z.number().int().min(0).max(50).optional(),
    vehicleTypes: z.array(vehicleTypeEnum).optional(),
    hourlyRate: z.number().min(100).max(5000).optional(),
    emergencyContactName: z.string().trim().max(80).optional(),
    emergencyContactPhone: z.string().trim().max(20).optional(),
  });

  app.post('/api/auth/register', async (req, res) => {
    try {
      const data = registerSchema.parse(req.body);
      const db = loadDb();
      const emailNorm = data.email.toLowerCase();

      if (db.users.some((u) => u.email.toLowerCase() === emailNorm)) {
        res.status(409).json({ error: 'An account with this email already exists.' });
        return;
      }

      const passwordHash = await bcrypt.hash(data.password, 10);
      const now = new Date().toISOString();
      const userId = uid('usr');

      const user = {
        id: userId,
        name: data.name,
        email: emailNorm,
        phone: data.phone,
        role: data.role,
        city: data.city,
        status: 'active' as const,
        emergencyContactName: data.emergencyContactName || '',
        emergencyContactPhone: data.emergencyContactPhone || '',
        createdAt: now,
        passwordHash,
      };

      db.users.push(user);

      let driverProfile = null;
      if (data.role === 'driver') {
        const coords = sanitizeCoords(data.city);
        const drvId = uid('drv');
        driverProfile = {
          id: drvId,
          userId,
          name: data.name,
          email: emailNorm,
          phone: data.phone,
          avatarUrl: '',
          city: data.city,
          zone: `${data.city} Central`,
          lat: coords.lat,
          lng: coords.lng,
          bio: `Professional acting driver based in ${data.city}, newly registered on DriverNet.`,
          experienceYears: data.experienceYears ?? 3,
          languages: ['English', 'Hindi'],
          vehicleTypes: (data.vehicleTypes?.length ? data.vehicleTypes : ['Sedan', 'Hatchback']) as VehicleType[],
          hourlyRate: data.hourlyRate ?? 280,
          outstationRatePerDay: (data.hourlyRate ?? 280) * 7,
          rating: 0,
          reviewCount: 0,
          completedTrips: 0,
          acceptanceRate: 100,
          onTimeRate: 100,
          availabilityStatus: 'offline' as const,
          instantAvailable: false,
          verified: false,
          approvalStatus: 'pending' as const,
          licenseNumber: data.licenseNumber || 'PENDING-UPLOAD',
          specialties: ['City Commute'],
          unavailableDates: [],
          documents: [],
          emergencyContactName: data.emergencyContactName || '',
          emergencyContactPhone: data.emergencyContactPhone || '',
          joinedAt: now,
        };
        db.drivers.push(driverProfile);

        for (const admin of db.users.filter((u) => u.role === 'admin')) {
          pushNotification(
            db,
            admin.id,
            'New driver application received',
            `${data.name} (${data.city}) registered and awaits document verification.`,
            'verification',
            '/admin'
          );
        }
      }

      pushNotification(
        db,
        userId,
        'Welcome to DriverNet',
        data.role === 'driver'
          ? 'Upload your Driving License and ID Proof from your dashboard to earn the Verified Driver badge.'
          : 'Your account is active. Browse verified drivers or try AI Matching to book your first trip.',
        'system',
        data.role === 'driver' ? '/driver' : '/drivers'
      );

      saveDb(db);

      const token = signAuthToken({
        sub: user.id,
        role: user.role,
        email: user.email,
        name: user.name,
      });

      res.status(201).json({
        token,
        user: toSafeUser(user),
        driverProfile,
      });
    } catch (err) {
      if (!handleZodError(res, err)) {
        res.status(500).json({ error: 'Unable to create account right now.' });
      }
    }
  });

  const loginSchema = z.object({
    email: z.string().trim().email(),
    password: z.string().min(1),
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      const data = loginSchema.parse(req.body);
      const db = loadDb();
      const user = db.users.find((u) => u.email.toLowerCase() === data.email.toLowerCase());
      if (!user) {
        res.status(401).json({ error: 'Invalid email or password.' });
        return;
      }
      if (user.status === 'suspended') {
        res.status(403).json({ error: 'This account is suspended. Contact support.' });
        return;
      }
      const match = await bcrypt.compare(data.password, user.passwordHash);
      if (!match) {
        res.status(401).json({ error: 'Invalid email or password.' });
        return;
      }
      const token = signAuthToken({
        sub: user.id,
        role: user.role,
        email: user.email,
        name: user.name,
      });
      const driverProfile = user.role === 'driver' ? db.drivers.find((d) => d.userId === user.id) || null : null;
      res.json({
        token,
        user: toSafeUser(user),
        driverProfile,
      });
    } catch (err) {
      if (!handleZodError(res, err)) {
        res.status(500).json({ error: 'Unable to sign in.' });
      }
    }
  });

  app.get('/api/auth/me', authenticate, (req: AuthenticatedRequest, res) => {
    const db = loadDb();
    const user = db.users.find((u) => u.id === req.user!.sub);
    if (!user) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    const driverProfile = user.role === 'driver' ? db.drivers.find((d) => d.userId === user.id) || null : null;
    res.json({ user: toSafeUser(user), driverProfile });
  });

  // --- Public Drivers & Matching ---
  app.get('/api/drivers', (req, res) => {
    const db = loadDb();
    const location = typeof req.query.location === 'string' ? req.query.location.trim().toLowerCase() : '';
    const vehicleType = typeof req.query.vehicleType === 'string' ? req.query.vehicleType.trim() : '';
    const date = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    const minExp = Number(req.query.minExp || 0);
    const minRating = Number(req.query.minRating || 0);
    const maxRate = Number(req.query.maxRate || 0);
    const availability = typeof req.query.availability === 'string' ? req.query.availability : '';
    const instantOnly = req.query.instant === 'true';
    const verifiedOnly = req.query.verifiedOnly !== 'false';
    const sort = typeof req.query.sort === 'string' ? req.query.sort : 'recommended';

    let list = db.drivers.filter((d) => {
      if (verifiedOnly && d.approvalStatus !== 'approved') return false;
      if (location) {
        const hay = `${d.city} ${d.zone} ${d.name} ${d.specialties.join(' ')}`.toLowerCase();
        if (!hay.includes(location)) return false;
      }
      if (vehicleType && vehicleType !== 'All' && !d.vehicleTypes.includes(vehicleType as VehicleType)) return false;
      if (date && d.unavailableDates.includes(date)) return false;
      if (!Number.isNaN(minExp) && minExp > 0 && d.experienceYears < minExp) return false;
      if (!Number.isNaN(minRating) && minRating > 0 && d.rating < minRating) return false;
      if (!Number.isNaN(maxRate) && maxRate > 0 && d.hourlyRate > maxRate) return false;
      if (availability === 'available' && d.availabilityStatus !== 'available') return false;
      if (instantOnly && !d.instantAvailable) return false;
      return true;
    });

    list = [...list].sort((a, b) => {
      if (sort === 'rating') return b.rating - a.rating;
      if (sort === 'experience') return b.experienceYears - a.experienceYears;
      if (sort === 'price_asc') return a.hourlyRate - b.hourlyRate;
      if (sort === 'price_desc') return b.hourlyRate - a.hourlyRate;
      // Smart recommended ordering: available + rating + trips + verified
      const score = (d: typeof a) =>
        (d.verified ? 25 : 0) +
        (d.availabilityStatus === 'available' ? 20 : 0) +
        (d.instantAvailable ? 8 : 0) +
        d.rating * 10 +
        Math.min(12, d.experienceYears);
      return score(b) - score(a);
    });

    // Omit sensitive emergency phone from public listings
    const publicDrivers = list.map(({ emergencyContactPhone: _p, documents, ...rest }) => ({
      ...rest,
      documents: documents.map(({ storedFile: _sf, ...docRest }) => docRest),
    }));

    res.json({ drivers: publicDrivers, total: publicDrivers.length });
  });

  app.get('/api/drivers/:id', (req, res) => {
    const db = loadDb();
    const driver = db.drivers.find((d) => d.id === req.params.id);
    if (!driver) {
      res.status(404).json({ error: 'Driver profile not found.' });
      return;
    }
    const reviews = db.reviews
      .filter((r) => r.driverId === driver.id && r.status === 'approved')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const bookedDates = db.bookings
      .filter((b) => b.driverId === driver.id && ['pending', 'accepted', 'en_route', 'in_progress'].includes(b.status))
      .map((b) => b.scheduledDate);

    const { emergencyContactPhone: _p, documents, ...publicDriver } = driver;
    res.json({
      driver: {
        ...publicDriver,
        documents: documents.map(({ storedFile: _sf, ...docRest }) => docRest),
      },
      reviews,
      bookedDates: Array.from(new Set(bookedDates)),
    });
  });

  app.get('/api/testimonials', (_req, res) => {
    const db = loadDb();
    const reviews = db.reviews
      .filter((r) => r.status === 'approved')
      .sort((a, b) => b.rating - a.rating)
      .slice(0, 6);
    res.json({ testimonials: reviews });
  });

  // --- Fare Calculator ---
  const fareSchema = z.object({
    hourlyRate: z.number().min(50).max(5000).default(300),
    durationHours: z.number().min(1).max(72).default(4),
    estimatedKm: z.number().min(0).max(2000).default(30),
    vehicleType: vehicleTypeEnum.default('Sedan'),
    tripType: tripTypeEnum.default('hourly'),
    scheduledTime: z.string().default('10:00'),
  });

  app.post('/api/fare/calculate', (req, res) => {
    try {
      const params = fareSchema.parse(req.body);
      res.json({ fare: calculateFare(params) });
    } catch (err) {
      if (!handleZodError(res, err)) {
        res.status(500).json({ error: 'Unable to calculate fare.' });
      }
    }
  });

  // --- AI Driver Recommendations (Gemini Server-Side) ---
  const recommendSchema = z.object({
    tripDescription: z.string().trim().min(5).max(500),
    city: z.string().trim().max(60).optional(),
    vehicleType: z.string().trim().max(30).optional(),
    bookingMode: z.enum(['instant', 'scheduled']).optional(),
    durationHours: z.number().min(1).max(72).optional(),
  });

  app.post('/api/ai/recommend', async (req, res) => {
    try {
      const data = recommendSchema.parse(req.body);
      const db = loadDb();
      let pool = db.drivers.filter((d) => d.approvalStatus === 'approved');
      if (data.city && data.city.toLowerCase() !== 'all') {
        const cityMatches = pool.filter((d) => d.city.toLowerCase().includes(data.city!.toLowerCase()));
        if (cityMatches.length > 0) pool = cityMatches;
      }
      if (pool.length === 0) {
        res.status(404).json({ error: 'No verified drivers are currently available for matching.' });
        return;
      }
      const result = await generateDriverRecommendations({
        ...data,
        drivers: pool,
      });
      res.json(result);
    } catch (err) {
      if (handleZodError(res, err)) return;
      const msg = err instanceof Error ? err.message : 'Unable to generate recommendations right now.';
      if (msg.includes('GEMINI_API_KEY')) {
        res.status(503).json({ error: 'AI matching is not configured yet. Please check Settings > Secrets.' });
        return;
      }
      if (msg.includes('429') || msg.toLowerCase().includes('quota')) {
        res.status(429).json({ error: 'AI matching quota reached temporarily. Please try again shortly.' });
        return;
      }
      res.status(502).json({ error: 'AI recommendation service is unavailable right now. Try standard filters.' });
    }
  });

  // --- Contact Form ---
  const contactSchema = z.object({
    name: z.string().trim().min(2).max(80),
    email: z.string().trim().email().max(120),
    phone: z.string().trim().min(7).max(20),
    topic: z.string().trim().min(2).max(80),
    message: z.string().trim().min(10).max(1500),
  });

  app.post('/api/contact', (req, res) => {
    try {
      const data = contactSchema.parse(req.body);
      const db = loadDb();
      const entry = {
        id: uid('cnt'),
        ...data,
        createdAt: new Date().toISOString(),
      };
      db.contacts.unshift(entry);
      saveDb(db);
      res.status(201).json({ message: 'Your inquiry has been sent to the DriverNet dispatch team.', inquiry: entry });
    } catch (err) {
      if (!handleZodError(res, err)) {
        res.status(500).json({ error: 'Unable to submit message.' });
      }
    }
  });

  // --- Bookings ---
  const bookingSchema = z.object({
    driverId: z.string().min(1),
    bookingMode: z.enum(['instant', 'scheduled']),
    tripType: tripTypeEnum,
    vehicleType: vehicleTypeEnum,
    vehicleModel: z.string().trim().min(2).max(80),
    pickupLocation: z.string().trim().min(4).max(200),
    dropLocation: z.string().trim().min(4).max(200),
    city: z.string().trim().min(2).max(60),
    scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    scheduledTime: z.string().regex(/^\d{2}:\d{2}$/),
    durationHours: z.number().min(1).max(72),
    estimatedKm: z.number().min(1).max(2000),
    notes: z.string().trim().max(400).optional(),
  });

  app.post('/api/bookings', authenticate, requireRole('customer', 'admin'), (req: AuthenticatedRequest, res) => {
    try {
      const data = bookingSchema.parse(req.body);
      const db = loadDb();
      const customer = db.users.find((u) => u.id === req.user!.sub);
      const driver = db.drivers.find((d) => d.id === data.driverId);

      if (!customer) {
        res.status(404).json({ error: 'Customer account not found.' });
        return;
      }
      if (!driver || driver.approvalStatus !== 'approved') {
        res.status(404).json({ error: 'Selected driver is not available for booking.' });
        return;
      }
      if (driver.unavailableDates.includes(data.scheduledDate)) {
        res.status(409).json({ error: `${driver.name} is unavailable on ${data.scheduledDate}. Please pick another date.` });
        return;
      }

      const fare = calculateFare({
        hourlyRate: driver.hourlyRate,
        durationHours: data.durationHours,
        estimatedKm: data.estimatedKm,
        vehicleType: data.vehicleType as VehicleType,
        tripType: data.tripType as TripType,
        scheduledTime: data.scheduledTime,
      });

      const pickupCoords = { lat: driver.lat, lng: driver.lng };
      const dropCoords = getDropCoords(data.city, pickupCoords, data.estimatedKm);
      const now = new Date().toISOString();
      const codeNum = 1050 + db.bookings.length;

      const booking = {
        id: uid('bkg'),
        bookingCode: `DN-2026-${codeNum}`,
        customerId: customer.id,
        customerName: customer.name,
        customerPhone: customer.phone,
        driverId: driver.id,
        driverName: driver.name,
        driverPhone: driver.phone,
        driverAvatarUrl: driver.avatarUrl,
        bookingMode: data.bookingMode,
        tripType: data.tripType,
        vehicleType: data.vehicleType,
        vehicleModel: data.vehicleModel,
        pickupLocation: data.pickupLocation,
        dropLocation: data.dropLocation,
        city: data.city,
        pickupCoords,
        dropCoords,
        currentDriverCoords: {
          lat: Number((pickupCoords.lat - 0.012).toFixed(5)),
          lng: Number((pickupCoords.lng - 0.008).toFixed(5)),
        },
        scheduledDate: data.scheduledDate,
        scheduledTime: data.scheduledTime,
        durationHours: data.durationHours,
        estimatedKm: data.estimatedKm,
        notes: data.notes || '',
        status: (data.bookingMode === 'instant' ? 'accepted' : 'pending') as BookingStatus,
        fare,
        paymentStatus: 'pending' as const,
        trackingProgress: data.bookingMode === 'instant' ? 12 : 0,
        createdAt: now,
        updatedAt: now,
      };

      db.bookings.unshift(booking);

      pushNotification(
        db,
        driver.userId,
        data.bookingMode === 'instant' ? 'Instant booking confirmed' : 'New booking request',
        `${customer.name} booked you for ${data.scheduledDate} at ${data.scheduledTime} (${data.vehicleType}).`,
        'booking',
        '/driver'
      );
      pushNotification(
        db,
        customer.id,
        `Booking ${booking.bookingCode} created`,
        data.bookingMode === 'instant'
          ? `${driver.name} is assigned for your instant trip. Complete payment to generate your invoice.`
          : `Sent to ${driver.name} for confirmation. You can track status from your dashboard.`,
        'booking',
        '/customer'
      );

      saveDb(db);
      res.status(201).json({ booking });
    } catch (err) {
      if (!handleZodError(res, err)) {
        res.status(500).json({ error: 'Unable to create booking.' });
      }
    }
  });

  app.get('/api/bookings', authenticate, (req: AuthenticatedRequest, res) => {
    const db = loadDb();
    const user = req.user!;
    let list = db.bookings;
    if (user.role === 'customer') {
      list = list.filter((b) => b.customerId === user.sub);
    } else if (user.role === 'driver') {
      const drv = db.drivers.find((d) => d.userId === user.sub);
      list = drv ? list.filter((b) => b.driverId === drv.id) : [];
    }
    res.json({ bookings: [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
  });

  app.get('/api/bookings/:id', authenticate, (req: AuthenticatedRequest, res) => {
    const db = loadDb();
    const booking = db.bookings.find((b) => b.id === req.params.id);
    if (!booking) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }
    const user = req.user!;
    const drv = user.role === 'driver' ? db.drivers.find((d) => d.userId === user.sub) : null;
    if (
      user.role !== 'admin' &&
      booking.customerId !== user.sub &&
      (!drv || booking.driverId !== drv.id)
    ) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    res.json({ booking });
  });

  const statusSchema = z.object({
    status: z.enum(['accepted', 'rejected', 'en_route', 'in_progress', 'completed', 'cancelled']),
    reason: z.string().trim().max(300).optional(),
  });

  app.patch('/api/bookings/:id/status', authenticate, (req: AuthenticatedRequest, res) => {
    try {
      const data = statusSchema.parse(req.body);
      const db = loadDb();
      const booking = db.bookings.find((b) => b.id === req.params.id);
      if (!booking) {
        res.status(404).json({ error: 'Booking not found.' });
        return;
      }

      const user = req.user!;
      const drv = db.drivers.find((d) => d.id === booking.driverId);

      if (user.role === 'customer') {
        if (booking.customerId !== user.sub) {
          res.status(403).json({ error: 'Access denied.' });
          return;
        }
        if (data.status !== 'cancelled' || !['pending', 'accepted'].includes(booking.status)) {
          res.status(400).json({ error: 'Customers can only cancel pending or accepted bookings.' });
          return;
        }
        booking.cancellationReason = data.reason || 'Cancelled by customer';
      } else if (user.role === 'driver') {
        if (!drv || drv.userId !== user.sub) {
          res.status(403).json({ error: 'Access denied.' });
          return;
        }
        if (!['accepted', 'rejected', 'en_route', 'in_progress', 'completed'].includes(data.status)) {
          res.status(400).json({ error: 'Invalid status transition for driver.' });
          return;
        }
      }

      booking.status = data.status;
      booking.updatedAt = new Date().toISOString();

      if (data.status === 'en_route') booking.trackingProgress = Math.max(booking.trackingProgress, 25);
      if (data.status === 'in_progress') booking.trackingProgress = Math.max(booking.trackingProgress, 55);
      if (data.status === 'completed') {
        booking.trackingProgress = 100;
        booking.currentDriverCoords = { ...booking.dropCoords };
        if (drv) {
          drv.completedTrips += 1;
          drv.lat = booking.dropCoords.lat;
          drv.lng = booking.dropCoords.lng;
        }
      }
      if (data.status === 'cancelled' && data.reason) {
        booking.cancellationReason = data.reason;
      }

      const labels: Record<string, string> = {
        accepted: 'Booking accepted by driver',
        rejected: 'Booking declined by driver',
        en_route: 'Driver is en route to pickup',
        in_progress: 'Trip is now in progress',
        completed: 'Trip completed successfully',
        cancelled: 'Booking cancelled',
      };

      pushNotification(
        db,
        booking.customerId,
        `${booking.bookingCode}: ${labels[data.status]}`,
        `${booking.driverName} · ${booking.pickupLocation}`,
        'booking',
        '/customer'
      );
      if (drv) {
        pushNotification(
          db,
          drv.userId,
          `${booking.bookingCode}: ${labels[data.status]}`,
          `${booking.customerName} · ${booking.scheduledDate} ${booking.scheduledTime}`,
          'booking',
          '/driver'
        );
      }

      saveDb(db);
      res.json({ booking });
    } catch (err) {
      if (!handleZodError(res, err)) {
        res.status(500).json({ error: 'Unable to update booking status.' });
      }
    }
  });

  // Live GPS step simulation / update for active bookings
  app.patch('/api/bookings/:id/location', authenticate, (req: AuthenticatedRequest, res) => {
    const db = loadDb();
    const booking = db.bookings.find((b) => b.id === req.params.id);
    if (!booking) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }
    const user = req.user!;
    const drv = db.drivers.find((d) => d.id === booking.driverId);
    if (
      user.role !== 'admin' &&
      booking.customerId !== user.sub &&
      (!drv || drv.userId !== user.sub)
    ) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }

    const customLat = Number(req.body?.lat);
    const customLng = Number(req.body?.lng);
    if (!Number.isNaN(customLat) && !Number.isNaN(customLng) && req.body?.lat !== undefined) {
      booking.currentDriverCoords = { lat: customLat, lng: customLng };
    } else {
      const nextProgress = Math.min(100, booking.trackingProgress + 12);
      booking.trackingProgress = nextProgress;
      const t = nextProgress / 100;
      booking.currentDriverCoords = {
        lat: Number((booking.pickupCoords.lat + (booking.dropCoords.lat - booking.pickupCoords.lat) * t).toFixed(5)),
        lng: Number((booking.pickupCoords.lng + (booking.dropCoords.lng - booking.pickupCoords.lng) * t).toFixed(5)),
      };
      if (nextProgress >= 100 && booking.status === 'in_progress') {
        booking.status = 'completed';
      } else if (nextProgress >= 50 && booking.status === 'en_route') {
        booking.status = 'in_progress';
      }
    }
    booking.updatedAt = new Date().toISOString();
    saveDb(db);
    res.json({ booking });
  });

  // --- Payments & Digital Invoices ---
  const paySchema = z.object({
    method: z.enum(['UPI', 'Card', 'NetBanking', 'Corporate']),
  });

  app.post('/api/payments/:bookingId/pay', authenticate, requireRole('customer', 'admin'), (req: AuthenticatedRequest, res) => {
    try {
      const data = paySchema.parse(req.body);
      const db = loadDb();
      const booking = db.bookings.find((b) => b.id === req.params.bookingId);
      if (!booking) {
        res.status(404).json({ error: 'Booking not found.' });
        return;
      }
      if (req.user!.role !== 'admin' && booking.customerId !== req.user!.sub) {
        res.status(403).json({ error: 'Access denied.' });
        return;
      }
      if (booking.paymentStatus === 'paid') {
        res.status(400).json({ error: 'This booking is already paid.' });
        return;
      }

      const invNum = `INV-2026-${String(850 + db.payments.length).padStart(4, '0')}`;
      const payId = uid('pay');
      const payment = {
        id: payId,
        invoiceNumber: invNum,
        bookingId: booking.id,
        bookingCode: booking.bookingCode,
        customerId: booking.customerId,
        customerName: booking.customerName,
        driverId: booking.driverId,
        driverName: booking.driverName,
        amount: booking.fare.total,
        driverPayout: Math.round(booking.fare.total * 0.84),
        platformCommission: Math.round(booking.fare.total * 0.16),
        method: data.method,
        status: 'paid' as const,
        transactionRef: `TXN${Date.now().toString().slice(-9)}`,
        paidAt: new Date().toISOString(),
      };

      db.payments.unshift(payment);
      booking.paymentStatus = 'paid';
      booking.paymentId = payId;
      booking.invoiceNumber = invNum;
      booking.updatedAt = new Date().toISOString();

      pushNotification(
        db,
        booking.customerId,
        `Payment received · ${invNum}`,
        `INR ${payment.amount} paid via ${data.method} for ${booking.bookingCode}.`,
        'payment',
        '/customer'
      );
      const drv = db.drivers.find((d) => d.id === booking.driverId);
      if (drv) {
        pushNotification(
          db,
          drv.userId,
          `Payout scheduled · ${booking.bookingCode}`,
          `Estimated driver payout INR ${payment.driverPayout} after trip completion.`,
          'payment',
          '/driver'
        );
      }

      saveDb(db);
      res.status(201).json({ payment, booking });
    } catch (err) {
      if (!handleZodError(res, err)) {
        res.status(500).json({ error: 'Unable to process payment.' });
      }
    }
  });

  app.get('/api/payments', authenticate, (req: AuthenticatedRequest, res) => {
    const db = loadDb();
    const user = req.user!;
    let list = db.payments;
    if (user.role === 'customer') {
      list = list.filter((p) => p.customerId === user.sub);
    } else if (user.role === 'driver') {
      const drv = db.drivers.find((d) => d.userId === user.sub);
      list = drv ? list.filter((p) => p.driverId === drv.id) : [];
    }
    res.json({ payments: [...list].sort((a, b) => b.paidAt.localeCompare(a.paidAt)) });
  });

  // --- Reviews ---
  const reviewSchema = z.object({
    bookingId: z.string().min(1),
    rating: z.number().min(1).max(5),
    comment: z.string().trim().min(10).max(600),
    tags: z.array(z.string().trim().max(30)).max(5).optional(),
  });

  app.post('/api/reviews', authenticate, requireRole('customer'), (req: AuthenticatedRequest, res) => {
    try {
      const data = reviewSchema.parse(req.body);
      const db = loadDb();
      const booking = db.bookings.find((b) => b.id === data.bookingId && b.customerId === req.user!.sub);
      if (!booking) {
        res.status(404).json({ error: 'Booking not found.' });
        return;
      }
      if (booking.status !== 'completed') {
        res.status(400).json({ error: 'You can only review completed trips.' });
        return;
      }
      if (booking.reviewed) {
        res.status(400).json({ error: 'You have already reviewed this trip.' });
        return;
      }
      const customer = db.users.find((u) => u.id === req.user!.sub)!;
      const driver = db.drivers.find((d) => d.id === booking.driverId);

      const review = {
        id: uid('rev'),
        bookingId: booking.id,
        driverId: booking.driverId,
        driverName: booking.driverName,
        customerId: customer.id,
        customerName: customer.name,
        customerCity: customer.city,
        rating: data.rating,
        comment: data.comment,
        tags: data.tags || ['Reliable'],
        status: 'approved' as const,
        createdAt: new Date().toISOString(),
      };
      db.reviews.unshift(review);
      booking.reviewed = true;

      if (driver) {
        const drvReviews = db.reviews.filter((r) => r.driverId === driver.id && r.status === 'approved');
        const avg = drvReviews.reduce((sum, r) => sum + r.rating, 0) / drvReviews.length;
        driver.rating = Number(avg.toFixed(2));
        driver.reviewCount = drvReviews.length;
      }

      saveDb(db);
      res.status(201).json({ review });
    } catch (err) {
      if (!handleZodError(res, err)) {
        res.status(500).json({ error: 'Unable to submit review.' });
      }
    }
  });

  // --- Complaints ---
  const complaintSchema = z.object({
    bookingId: z.string().optional(),
    subject: z.string().trim().min(5).max(120),
    category: z.enum(['Safety', 'Punctuality', 'Billing', 'Behavior', 'Technical']),
    description: z.string().trim().min(10).max(1000),
    severity: z.enum(['low', 'medium', 'high']).default('medium'),
  });

  app.get('/api/complaints', authenticate, (req: AuthenticatedRequest, res) => {
    const db = loadDb();
    const list = req.user!.role === 'admin' ? db.complaints : db.complaints.filter((c) => c.userId === req.user!.sub);
    res.json({ complaints: [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
  });

  app.post('/api/complaints', authenticate, (req: AuthenticatedRequest, res) => {
    try {
      const data = complaintSchema.parse(req.body);
      const db = loadDb();
      const user = db.users.find((u) => u.id === req.user!.sub);
      if (!user) {
        res.status(404).json({ error: 'User not found.' });
        return;
      }
      const booking = data.bookingId ? db.bookings.find((b) => b.id === data.bookingId) : undefined;
      const now = new Date().toISOString();
      const complaint = {
        id: uid('cmp'),
        ticketCode: `CMP-2026-${String(15 + db.complaints.length).padStart(3, '0')}`,
        bookingId: booking?.id,
        bookingCode: booking?.bookingCode,
        userId: user.id,
        userName: user.name,
        userRole: user.role,
        subject: data.subject,
        category: data.category,
        description: data.description,
        severity: data.severity,
        status: 'open' as const,
        createdAt: now,
        updatedAt: now,
      };
      db.complaints.unshift(complaint);
      for (const admin of db.users.filter((u) => u.role === 'admin')) {
        pushNotification(db, admin.id, `Complaint ${complaint.ticketCode}`, `${user.name}: ${data.subject}`, 'safety', '/admin');
      }
      saveDb(db);
      res.status(201).json({ complaint });
    } catch (err) {
      if (!handleZodError(res, err)) {
        res.status(500).json({ error: 'Unable to submit complaint.' });
      }
    }
  });

  // --- Emergency SOS ---
  const sosSchema = z.object({
    bookingId: z.string().optional(),
    locationLabel: z.string().trim().min(2).max(200),
    lat: z.number().optional(),
    lng: z.number().optional(),
    message: z.string().trim().min(4).max(400),
  });

  app.get('/api/sos', authenticate, (req: AuthenticatedRequest, res) => {
    const db = loadDb();
    const list = req.user!.role === 'admin' ? db.sosAlerts : db.sosAlerts.filter((s) => s.userId === req.user!.sub);
    res.json({ alerts: [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
  });

  app.post('/api/sos', authenticate, (req: AuthenticatedRequest, res) => {
    try {
      const data = sosSchema.parse(req.body);
      const db = loadDb();
      const user = db.users.find((u) => u.id === req.user!.sub);
      if (!user) {
        res.status(404).json({ error: 'User not found.' });
        return;
      }
      const booking = data.bookingId ? db.bookings.find((b) => b.id === data.bookingId) : undefined;
      const now = new Date().toISOString();
      const alert = {
        id: uid('sos'),
        userId: user.id,
        userName: user.name,
        userPhone: user.phone,
        userRole: user.role,
        bookingId: booking?.id,
        bookingCode: booking?.bookingCode,
        locationLabel: data.locationLabel,
        coords: {
          lat: data.lat ?? booking?.currentDriverCoords.lat ?? 12.9716,
          lng: data.lng ?? booking?.currentDriverCoords.lng ?? 77.5946,
        },
        message: data.message,
        status: 'active' as const,
        createdAt: now,
        updatedAt: now,
      };
      db.sosAlerts.unshift(alert);
      for (const admin of db.users.filter((u) => u.role === 'admin')) {
        pushNotification(
          db,
          admin.id,
          `Urgent SOS alert from ${user.name}`,
          `${data.locationLabel} · ${data.message}`,
          'safety',
          '/admin'
        );
      }
      saveDb(db);
      res.status(201).json({ alert });
    } catch (err) {
      if (!handleZodError(res, err)) {
        res.status(500).json({ error: 'Unable to dispatch SOS alert.' });
      }
    }
  });

  // --- Notifications ---
  app.get('/api/notifications', authenticate, (req: AuthenticatedRequest, res) => {
    const db = loadDb();
    const list = db.notifications
      .filter((n) => n.userId === req.user!.sub)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 30);
    res.json({ notifications: list });
  });

  app.patch('/api/notifications/:id/read', authenticate, (req: AuthenticatedRequest, res) => {
    const db = loadDb();
    const item = db.notifications.find((n) => n.id === req.params.id && n.userId === req.user!.sub);
    if (!item) {
      res.status(404).json({ error: 'Notification not found.' });
      return;
    }
    item.read = true;
    saveDb(db);
    res.json({ notification: item });
  });

  app.post('/api/notifications/read-all', authenticate, (req: AuthenticatedRequest, res) => {
    const db = loadDb();
    for (const n of db.notifications) {
      if (n.userId === req.user!.sub) n.read = true;
    }
    saveDb(db);
    res.json({ ok: true });
  });

  // --- Driver Module Routes ---
  const driverProfileUpdateSchema = z.object({
    bio: z.string().trim().min(10).max(600).optional(),
    city: z.string().trim().min(2).max(60).optional(),
    zone: z.string().trim().min(2).max(80).optional(),
    experienceYears: z.number().int().min(0).max(50).optional(),
    hourlyRate: z.number().min(100).max(5000).optional(),
    outstationRatePerDay: z.number().min(500).max(20000).optional(),
    vehicleTypes: z.array(vehicleTypeEnum).min(1).optional(),
    languages: z.array(z.string().trim().min(2).max(30)).min(1).optional(),
    specialties: z.array(z.string().trim().min(2).max(40)).max(6).optional(),
    availabilityStatus: z.enum(['available', 'busy', 'offline']).optional(),
    instantAvailable: z.boolean().optional(),
    unavailableDates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
    emergencyContactName: z.string().trim().max(80).optional(),
    emergencyContactPhone: z.string().trim().max(20).optional(),
  });

  app.patch('/api/driver/profile', authenticate, requireRole('driver'), (req: AuthenticatedRequest, res) => {
    try {
      const data = driverProfileUpdateSchema.parse(req.body);
      const db = loadDb();
      const drv = db.drivers.find((d) => d.userId === req.user!.sub);
      if (!drv) {
        res.status(404).json({ error: 'Driver profile not found.' });
        return;
      }
      Object.assign(drv, data);
      saveDb(db);
      res.json({ driverProfile: drv });
    } catch (err) {
      if (!handleZodError(res, err)) {
        res.status(500).json({ error: 'Unable to update driver profile.' });
      }
    }
  });

  const docUploadSchema = z.object({
    type: z.enum(['license', 'identity']),
    docNumber: z.string().trim().min(4).max(50),
    mimeType: z.string().refine((m) => m in ALLOWED_DOC_MIMES, {
      message: 'Only PNG, JPEG, or PDF documents are supported.',
    }),
    originalName: z.string().trim().min(1).max(120),
    base64Data: z.string().min(20).max(3_000_000),
  });

  app.post('/api/driver/documents', authenticate, requireRole('driver'), (req: AuthenticatedRequest, res) => {
    try {
      const data = docUploadSchema.parse(req.body);
      const db = loadDb();
      const drv = db.drivers.find((d) => d.userId === req.user!.sub);
      if (!drv) {
        res.status(404).json({ error: 'Driver profile not found.' });
        return;
      }

      const ext = ALLOWED_DOC_MIMES[data.mimeType];
      const storedFile = `${uid('doc')}${ext}`;
      const targetPath = path.resolve(UPLOADS_DIR, storedFile);
      if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
        res.status(400).json({ error: 'Invalid storage path.' });
        return;
      }

      const rawBase64 = data.base64Data.includes(',') ? data.base64Data.split(',')[1] : data.base64Data;
      const buffer = Buffer.from(rawBase64, 'base64');
      if (buffer.length > 2 * 1024 * 1024) {
        res.status(413).json({ error: 'File must be 2 MB or smaller.' });
        return;
      }
      fs.writeFileSync(targetPath, buffer);

      const label = data.type === 'license' ? 'Driving License' : 'Identity Proof';
      const existingIdx = drv.documents.findIndex((d) => d.type === data.type);
      const docRecord = {
        id: uid('doc'),
        type: data.type,
        label,
        docNumber: data.docNumber,
        storedFile,
        mimeType: data.mimeType,
        originalName: path.basename(data.originalName),
        status: 'pending' as const,
        uploadedAt: new Date().toISOString(),
      };
      if (existingIdx >= 0) {
        drv.documents[existingIdx] = docRecord;
      } else {
        drv.documents.push(docRecord);
      }
      if (data.type === 'license') drv.licenseNumber = data.docNumber;

      for (const admin of db.users.filter((u) => u.role === 'admin')) {
        pushNotification(
          db,
          admin.id,
          `${label} uploaded by ${drv.name}`,
          `Document ${data.docNumber} is ready for verification review.`,
          'verification',
          '/admin'
        );
      }
      saveDb(db);
      res.status(201).json({ driverProfile: drv, document: docRecord });
    } catch (err) {
      if (!handleZodError(res, err)) {
        res.status(500).json({ error: 'Unable to upload document.' });
      }
    }
  });

  app.get('/api/driver/earnings', authenticate, requireRole('driver'), (req: AuthenticatedRequest, res) => {
    const db = loadDb();
    const drv = db.drivers.find((d) => d.userId === req.user!.sub);
    if (!drv) {
      res.status(404).json({ error: 'Driver profile not found.' });
      return;
    }
    const payments = db.payments.filter((p) => p.driverId === drv.id && p.status === 'paid');
    const totalEarnings = payments.reduce((sum, p) => sum + p.driverPayout, 0);
    const reviews = db.reviews.filter((r) => r.driverId === drv.id && r.status === 'approved');
    res.json({
      totalEarnings,
      paidTrips: payments.length,
      avgPayout: payments.length ? Math.round(totalEarnings / payments.length) : 0,
      monthlySeries: [
        { month: 'Jul', earnings: Math.round(totalEarnings * 0.62) + 8400 },
        { month: 'Aug', earnings: Math.round(totalEarnings * 0.78) + 9200 },
        { month: 'Sep', earnings: Math.round(totalEarnings * 0.85) + 11400 },
        { month: 'Oct', earnings: Math.round(totalEarnings * 0.91) + 12800 },
        { month: 'Nov', earnings: Math.round(totalEarnings * 1.05) + 14200 },
        { month: 'Dec', earnings: totalEarnings + 12600 },
      ],
      payments,
      reviews,
    });
  });

  // Confined document download for admin or owning driver
  app.get('/api/documents/:filename', authenticate, (req: AuthenticatedRequest, res) => {
    const filename = path.basename(req.params.filename);
    const db = loadDb();
    const owner = db.drivers.find((d) => d.documents.some((doc) => doc.storedFile === filename));
    if (!owner) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }
    if (req.user!.role !== 'admin' && owner.userId !== req.user!.sub) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    const resolved = path.resolve(UPLOADS_DIR, filename);
    if (!resolved.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'File unavailable.' });
      return;
    }
    res.sendFile(resolved);
  });

  // --- Admin Module Routes ---
  app.get('/api/admin/overview', authenticate, requireRole('admin'), (_req, res) => {
    const db = loadDb();
    const totalRevenue = db.payments.filter((p) => p.status === 'paid').reduce((sum, p) => sum + p.amount, 0);
    const commissionRevenue = db.payments
      .filter((p) => p.status === 'paid')
      .reduce((sum, p) => sum + p.platformCommission, 0);

    const statusCounts: Record<string, number> = {};
    for (const b of db.bookings) {
      statusCounts[b.status] = (statusCounts[b.status] || 0) + 1;
    }

    res.json({
      kpis: {
        totalCustomers: db.users.filter((u) => u.role === 'customer').length,
        totalDrivers: db.drivers.length,
        verifiedDrivers: db.drivers.filter((d) => d.verified).length,
        pendingApprovals: db.drivers.filter((d) => d.approvalStatus === 'pending').length,
        totalBookings: db.bookings.length,
        activeBookings: db.bookings.filter((b) => ['accepted', 'en_route', 'in_progress'].includes(b.status)).length,
        totalRevenue,
        commissionRevenue,
        openComplaints: db.complaints.filter((c) => c.status !== 'resolved').length,
        activeSOS: db.sosAlerts.filter((s) => s.status === 'active').length,
      },
      revenueSeries: [
        { month: 'Jul', revenue: 64500, bookings: 28 },
        { month: 'Aug', revenue: 79200, bookings: 34 },
        { month: 'Sep', revenue: 91800, bookings: 41 },
        { month: 'Oct', revenue: 108400, bookings: 47 },
        { month: 'Nov', revenue: 124600, bookings: 53 },
        { month: 'Dec', revenue: 138000 + totalRevenue, bookings: 58 + db.bookings.length },
      ],
      bookingStatusData: Object.entries(statusCounts).map(([name, value]) => ({ name, value })),
      verificationFunnel: [
        { stage: 'Applied', count: db.drivers.length + 4 },
        { stage: 'Docs Uploaded', count: db.drivers.filter((d) => d.documents.length > 0).length + 2 },
        { stage: 'Verified', count: db.drivers.filter((d) => d.verified).length },
        { stage: 'Active', count: db.drivers.filter((d) => d.availabilityStatus === 'available').length },
      ],
    });
  });

  app.get('/api/admin/users', authenticate, requireRole('admin'), (_req, res) => {
    const db = loadDb();
    res.json({ users: db.users.map(toSafeUser) });
  });

  app.patch('/api/admin/users/:id/status', authenticate, requireRole('admin'), (req, res) => {
    const parsed = z.object({ status: z.enum(['active', 'suspended']) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid status.' });
      return;
    }
    const db = loadDb();
    const user = db.users.find((u) => u.id === req.params.id);
    if (!user) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    user.status = parsed.data.status;
    saveDb(db);
    res.json({ user: toSafeUser(user) });
  });

  app.get('/api/admin/drivers', authenticate, requireRole('admin'), (_req, res) => {
    const db = loadDb();
    res.json({ drivers: db.drivers });
  });

  const verifyDriverSchema = z.object({
    approvalStatus: z.enum(['approved', 'rejected', 'pending']),
    verified: z.boolean().optional(),
    note: z.string().trim().max(300).optional(),
  });

  app.patch('/api/admin/drivers/:id/verify', authenticate, requireRole('admin'), (req, res) => {
    try {
      const data = verifyDriverSchema.parse(req.body);
      const db = loadDb();
      const drv = db.drivers.find((d) => d.id === req.params.id);
      if (!drv) {
        res.status(404).json({ error: 'Driver not found.' });
        return;
      }
      drv.approvalStatus = data.approvalStatus;
      drv.verified = data.verified ?? data.approvalStatus === 'approved';
      if (data.approvalStatus === 'approved') {
        drv.availabilityStatus = drv.availabilityStatus === 'offline' ? 'available' : drv.availabilityStatus;
        for (const doc of drv.documents) {
          doc.status = 'approved';
          if (data.note) doc.reviewedNote = data.note;
        }
      } else if (data.approvalStatus === 'rejected') {
        drv.availabilityStatus = 'offline';
        for (const doc of drv.documents) {
          doc.status = 'rejected';
          if (data.note) doc.reviewedNote = data.note;
        }
      }

      pushNotification(
        db,
        drv.userId,
        data.approvalStatus === 'approved'
          ? 'Driver application approved'
          : data.approvalStatus === 'rejected'
          ? 'Driver verification needs updates'
          : 'Driver application set to pending',
        data.note ||
          (data.approvalStatus === 'approved'
            ? 'Your Verified Driver badge is now live and you can receive bookings.'
            : 'Please review your uploaded documents in your profile.'),
        'verification',
        '/driver'
      );

      saveDb(db);
      res.json({ driver: drv });
    } catch (err) {
      if (!handleZodError(res, err)) {
        res.status(500).json({ error: 'Unable to update driver verification.' });
      }
    }
  });

  app.patch('/api/admin/complaints/:id', authenticate, requireRole('admin'), (req, res) => {
    const parsed = z
      .object({
        status: z.enum(['open', 'investigating', 'resolved']),
        resolutionNote: z.string().trim().max(500).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid complaint update.' });
      return;
    }
    const db = loadDb();
    const item = db.complaints.find((c) => c.id === req.params.id);
    if (!item) {
      res.status(404).json({ error: 'Complaint not found.' });
      return;
    }
    item.status = parsed.data.status;
    if (parsed.data.resolutionNote !== undefined) item.resolutionNote = parsed.data.resolutionNote;
    item.updatedAt = new Date().toISOString();

    pushNotification(
      db,
      item.userId,
      `Complaint ${item.ticketCode} marked ${item.status}`,
      parsed.data.resolutionNote || item.subject,
      'safety',
      item.userRole === 'driver' ? '/driver' : '/customer'
    );
    saveDb(db);
    res.json({ complaint: item });
  });

  app.patch('/api/admin/sos/:id', authenticate, requireRole('admin'), (req, res) => {
    const parsed = z
      .object({
        status: z.enum(['active', 'acknowledged', 'resolved']),
        responseNote: z.string().trim().max(500).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid SOS update.' });
      return;
    }
    const db = loadDb();
    const alert = db.sosAlerts.find((s) => s.id === req.params.id);
    if (!alert) {
      res.status(404).json({ error: 'SOS alert not found.' });
      return;
    }
    alert.status = parsed.data.status;
    if (parsed.data.responseNote !== undefined) alert.responseNote = parsed.data.responseNote;
    alert.updatedAt = new Date().toISOString();
    pushNotification(
      db,
      alert.userId,
      `Safety team update: SOS ${alert.status}`,
      parsed.data.responseNote || 'Our 24/7 dispatch team has updated your safety ticket.',
      'safety',
      alert.userRole === 'driver' ? '/driver' : '/customer'
    );
    saveDb(db);
    res.json({ alert });
  });

  app.get('/api/admin/reviews', authenticate, requireRole('admin'), (_req, res) => {
    const db = loadDb();
    res.json({ reviews: [...db.reviews].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
  });

  app.patch('/api/admin/reviews/:id', authenticate, requireRole('admin'), (req, res) => {
    const parsed = z.object({ status: z.enum(['approved', 'hidden']) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid review status.' });
      return;
    }
    const db = loadDb();
    const rev = db.reviews.find((r) => r.id === req.params.id);
    if (!rev) {
      res.status(404).json({ error: 'Review not found.' });
      return;
    }
    rev.status = parsed.data.status;
    saveDb(db);
    res.json({ review: rev });
  });

  app.get('/api/admin/contacts', authenticate, requireRole('admin'), (_req, res) => {
    const db = loadDb();
    res.json({ contacts: db.contacts });
  });

  app.patch('/api/admin/payments/:id/refund', authenticate, requireRole('admin'), (req, res) => {
    const db = loadDb();
    const pay = db.payments.find((p) => p.id === req.params.id);
    if (!pay) {
      res.status(404).json({ error: 'Payment not found.' });
      return;
    }
    pay.status = 'refunded';
    const bkg = db.bookings.find((b) => b.id === pay.bookingId);
    if (bkg) bkg.paymentStatus = 'refunded';
    pushNotification(
      db,
      pay.customerId,
      `Refund processed · ${pay.invoiceNumber}`,
      `INR ${pay.amount} refunded for booking ${pay.bookingCode}.`,
      'payment',
      '/customer'
    );
    saveDb(db);
    res.json({ payment: pay });
  });

  // 404 for unknown API routes
  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // --- Vite / Static serving ---
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`DriverNet server listening on http://localhost:${port}`);
  });
}

createApp().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
