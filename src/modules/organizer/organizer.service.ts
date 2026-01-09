import { Prisma } from "@prisma/client";
import { ApiError } from "../../utils/api-error";
import { PrismaService } from "../prisma/prisma.service";
import { MailService } from "../mail/email.service";
import { TransactionStatus } from "@prisma/client";
import { CloudinaryService } from "../cloudinary/cloudinary.service";
import { generateSlug } from "../../utils/generate-slug";

type TicketPayload = {
  name: string;
  price: number;
  quota: number;
  description?: string;
};

export class OrganizerService {
  private prisma: PrismaService;
  private mailService: MailService;
  private cloudinaryService: CloudinaryService;

  constructor() {
    this.prisma = new PrismaService();
    this.mailService = new MailService();
    this.cloudinaryService = new CloudinaryService();
  }

  /*
   * CREATE ORGANIZER PROFILE
   */
  createOrganizerProfile = async (
    userId: number,
    body: {
      organization_name: string;
      description?: string; // boleh optional dari FE
      phone?: string;
    }
  ) => {
    const existing = await this.prisma.organizers.findUnique({
      where: { user_id: userId },
    });

    if (existing) {
      throw new ApiError("Organizer profile already exists", 400);
    }

    // organizers.description di Prisma adalah String (WAJIB), jadi harus dipastikan string
    const description = body.description ?? "";

    // phone tidak ada di table organizers pada schema kamu.
    // Kalau kamu mau, bisa update user.phone_number di sini (opsional).
    if (body.phone) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { phone_number: body.phone },
      });
    }

    return this.prisma.organizers.create({
      data: {
        user_id: userId,
        organization_name: body.organization_name,
        description,
      },
    });
  };

  /*
   * CREATE EVENT
   */
  createEvent = async (
    organizerUserId: number,
    body: {
      title: string;
      description: string;
      start_date: string;
      end_date: string;
      location: string;
      category_id: number;
      tickets?: string;
    },
    image: Express.Multer.File
  ) => {
    const organizer = await this.prisma.organizers.findUnique({
      where: { user_id: organizerUserId },
    });

    if (!organizer) {
      throw new ApiError("Organizer not found", 404);
    }

    // Check if event title already exists
    const existingEvent = await this.prisma.event.findFirst({
      where: { title: body.title },
    });

    if (existingEvent) {
      throw new ApiError(
        "The event name already exists, please change the event name!",
        400
      );
    }

    // Parse tickets
    let tickets: TicketPayload[] = [];
    try {
      const raw = (body as any).tickets; // karena multipart -> string
      tickets = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      throw new ApiError("Invalid tickets format. Must be a JSON array.", 400);
    }

    if (!Array.isArray(tickets) || tickets.length < 1) {
      throw new ApiError("At least 1 ticket type is required.", 400);
    }

    // Validate tickets
    for (const [i, t] of tickets.entries()) {
      if (!t?.name || t.name.trim().length < 1) {
        throw new ApiError(`Ticket #${i + 1}: name is required.`, 400);
      }
      if (typeof t.price !== "number" || Number.isNaN(t.price) || t.price < 0) {
        throw new ApiError(`Ticket #${i + 1}: price must be >= 0.`, 400);
      }
      if (
        typeof t.quota !== "number" ||
        !Number.isInteger(t.quota) ||
        t.quota < 1
      ) {
        throw new ApiError(`Ticket #${i + 1}: quota must be at least 1.`, 400);
      }
    }

    // Upload image to Cloudinary
    const { secure_url } = await this.cloudinaryService.upload(image);

    // Generate slug and ensure uniqueness
    let slug = generateSlug(body.title);
    const existingSlug = await this.prisma.event.findUnique({
      where: { slug },
      select: { event_id: true },
    });

    if (existingSlug) {
      slug = `${slug}-${Date.now()}`;
    }

    // Create event with tickets
    await this.prisma.event.create({
      data: {
        title: body.title,
        slug,
        description: body.description,
        start_date: new Date(body.start_date),
        end_date: new Date(body.end_date),
        location: body.location,
        image: secure_url,
        category_id: Number(body.category_id),
        organizer_id: organizer.organizer_id,
        tickets: {
          create: tickets.map((t) => ({
            name: t.name.trim(),
            price: new Prisma.Decimal(t.price),
            stock: t.quota,
            description: (t.description ?? "").trim(),
          })),
        },
      },
    });

    return { message: "Event created successfully!" };
  };

  /*
   * DASHBOARD - EVENTS
   */
  getOrganizerEvents = async (userId: number) => {
    const organizer = await this.prisma.organizers.findUnique({
      where: { user_id: userId },
    });

    if (!organizer) {
      throw new ApiError("Organizer not found", 404);
    }

    return this.prisma.event.findMany({
      where: { organizer_id: organizer.organizer_id },
      include: {
        tickets: true,
        transactions: true,
      },
      orderBy: { created_at: "desc" },
    });
  };

  /*
   * DASHBOARD - TRANSACTIONS
   */
  getOrganizerTransactions = async (userId: number) => {
    const organizer = await this.prisma.organizers.findUnique({
      where: { user_id: userId },
    });

    if (!organizer) {
      throw new ApiError("Organizer not found", 404);
    }

    const transactions = await this.prisma.transactions.findMany({
      where: {
        events: {
          organizer_id: organizer.organizer_id,
        },
      },
      include: {
        user: true,
        tickets: true,
        payments: true,
        coupons: true,
      },
      orderBy: { created_at: "desc" },
    });

    // Transform BigInt values to strings for JSON serialization
    return transactions.map((transaction) => ({
      ...transaction,
      payments: transaction.payments.map((payment) => ({
        ...payment,
        payment_id: payment.payment_id.toString(),
      })),
      coupons: transaction.coupons
        ? {
            ...transaction.coupons,
            quota: transaction.coupons.quota.toString(),
          }
        : null,
    }));
  };

  /*
   * ACCEPT TRANSACTION
   */
  acceptTransaction = async (transactionId: string) => {
    return this.prisma.$transaction(async (tx) => {
      const trx = await tx.transactions.findUnique({
        where: { transaction_id: transactionId },
        include: {
          user: true,
          events: true,
        },
      });

      if (!trx) throw new ApiError("Transaction not found", 404);

      // "pending" tidak ada di enum kamu → gunakan status yang relevan
      // Saat organizer ngecek bukti bayar: biasanya WAITING_FOR_CONFIRMATION
      if (trx.status !== TransactionStatus.WAITING_FOR_CONFIRMATION) {
        throw new ApiError("Transaction already processed / invalid status", 400);
      }

      await tx.transactions.update({
        where: { transaction_id: transactionId },
        data: { status: TransactionStatus.PAID },
      });

      await this.mailService.sendEmail(
        trx.user.email,
        "Payment Accepted",
        "payment-accepted",
        { eventTitle: trx.events.title }
      );

      return { message: "Transaction accepted" };
    });
  };

  /*
   * REJECT TRANSACTION
   */
  rejectTransaction = async (transactionId: string) => {
    return this.prisma.$transaction(async (tx) => {
      const trx = await tx.transactions.findUnique({
        where: { transaction_id: transactionId },
        include: {
          tickets: true,
          user: true,
          points: true,
          coupons: true,
          events: true,
        },
      });

      if (!trx) throw new ApiError("Transaction not found", 404);

      if (trx.status !== TransactionStatus.WAITING_FOR_CONFIRMATION) {
        throw new ApiError("Transaction already processed / invalid status", 400);
      }

      await tx.transactions.update({
        where: { transaction_id: transactionId },
        data: { status: TransactionStatus.REJECT },
      });

      // balikin stok tiket
      await tx.tickets.update({
        where: { ticket_id: trx.ticket_id },
        data: {
          stock: { increment: trx.qty },
        },
      });

      // balikin quota kupon (kalau ada)
      if (trx.coupon_id && trx.coupons) {
        await tx.coupons.update({
          where: { coupon_id: trx.coupon_id },
          data: {
            quota: { increment: 1 },
          },
        });
      }

      // hapus points yang terkait trx ini (kalau ada)
      if (trx.points.length > 0) {
        for (const point of trx.points) {
          await tx.points.delete({
            where: { point_id: point.point_id },
          });
        }
      }

      await this.mailService.sendEmail(
        trx.user.email,
        "Payment Rejected",
        "payment-rejected",
        { eventTitle: trx.events.title }
      );

      return { message: "Transaction rejected & data restored" };
    });
  };

  /*
   * ATTENDEE LIST
   */
  getEventAttendees = async (eventId: string) => {
    const rows = await this.prisma.transactions.findMany({
      where: {
        event_id: eventId,
        status: TransactionStatus.PAID, // "accepted" tidak ada → PAID
      },
      select: {
        qty: true,
        base_price_at_time_buy: true,
        user: {
          select: {
            full_name: true,
            email: true,
          },
        },
      },
    });

    // total_price tidak ada di schema, jadi hitung manual
    return rows.map((r) => ({
      qty: r.qty,
      total_price: r.base_price_at_time_buy * r.qty,
      user: r.user,
    }));
  };

  /*
   * DASHBOARD STATISTICS
   */
  getOrganizerStats = async (userId: number) => {
    const organizer = await this.prisma.organizers.findUnique({
      where: { user_id: userId },
    });

    if (!organizer) {
      throw new ApiError("Organizer not found", 404);
    }

    const rows = await this.prisma.transactions.findMany({
      where: {
        events: {
          organizer_id: organizer.organizer_id,
        },
        status: TransactionStatus.PAID,
      },
      select: {
        created_at: true,
        base_price_at_time_buy: true,
        qty: true,
      },
      orderBy: { created_at: "asc" },
    });

    return rows.map((r) => ({
      created_at: r.created_at,
      total_price: r.base_price_at_time_buy * r.qty,
    }));
  };
}

/**
 * ==================================================
 * SERVICE WRAPPERS (UNTUK ROUTER)
 * ==================================================
 * Dibuat agar router bisa import function-style
 * TANPA mengubah logic class OrganizerService
 */

const organizerService = new OrganizerService();

/**
 * CREATE ORGANIZER PROFILE
 * POST /api/organizer/profile
 */
export const createOrganizerProfileService = (
  userId: number,
  body: {
    organization_name: string;
    description?: string;
    phone?: string;
  }
) => organizerService.createOrganizerProfile(userId, body);

/**
 * CREATE EVENT
 * POST /api/organizer/events
 */
export const createEventService = (
  userId: number,
  body: {
    title: string;
    description: string;
    start_date: string;
    end_date: string;
    location: string;
    category_id: number;
    tickets?: string;
  },
  image: Express.Multer.File
) => organizerService.createEvent(userId, body, image);

/**
 * GET ORGANIZER EVENTS
 * GET /api/organizer/events
 */
export const getOrganizerEventsService = (userId: number) =>
  organizerService.getOrganizerEvents(userId);

/**
 * GET ORGANIZER TRANSACTIONS
 * GET /api/organizer/transactions
 */
export const getOrganizerTransactionsService = (userId: number) =>
  organizerService.getOrganizerTransactions(userId);

/**
 * ACCEPT TRANSACTION
 * PATCH /api/organizer/transactions/:id/accept
 */
export const acceptTransactionService = (transactionId: string) =>
  organizerService.acceptTransaction(transactionId);

/**
 * REJECT TRANSACTION
 * PATCH /api/organizer/transactions/:id/reject
 */
export const rejectTransactionService = (transactionId: string) =>
  organizerService.rejectTransaction(transactionId);

/**
 * EVENT ATTENDEES
 * GET /api/organizer/events/:eventId/attendees
 */
export const getEventAttendeesService = (eventId: string) =>
  organizerService.getEventAttendees(eventId);

/**
 * ORGANIZER STATISTICS
 * GET /api/organizer/stats
 */
export const getOrganizerStatsService = (userId: number) =>
  organizerService.getOrganizerStats(userId);
