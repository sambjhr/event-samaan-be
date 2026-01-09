import { Prisma } from "@prisma/client";
import { ApiError } from "../../utils/api-error";
import { PrismaService } from "../prisma/prisma.service";
import { CreateReviewDTO } from "./dto/create-review.dto";

export class ReviewService {
  prisma: PrismaService;

  constructor() {
    this.prisma = new PrismaService();
  }

  createReview = async (body: CreateReviewDTO, authUserId: number) => {
    const trx = await this.prisma.transactions.findUnique({
      where: { transaction_id: body.transaction_id },
      select: {
        transaction_id: true,
        user_id: true,
        event_id: true,
        status: true,
        events: {
          select: {
            event_id: true,
            end_date: true,
            organizer_id: true,
          },
        },
      },
    });

    if (!trx) throw new ApiError("Transaction not found.", 404);

    if (trx.user_id !== authUserId) {
      throw new ApiError("You don't have access to this transaction.", 403);
    }

    if (trx.event_id !== body.event_id) {
      throw new ApiError("Event ID does not match this transaction.", 400);
    }

    const now = new Date();
    if (trx.events?.end_date && trx.events.end_date > now) {
      throw new ApiError("You can review only after the event has ended.", 400);
    }

    if (trx.status !== "WAITING_FOR_REVIEW") {
      throw new ApiError("This transaction is not eligible for review.", 400);
    }

    const existing = await this.prisma.reviews.findFirst({
      where: { transaction_id: body.transaction_id },
      select: { review_id: true },
    });

    if (existing) {
      throw new ApiError("Review for this transaction already exists.", 400);
    }

    if (!trx.events?.organizer_id) {
      throw new ApiError("Organizer not found for this event.", 404);
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // 1) create review (without include to avoid type conversion issues)
      const review = await tx.reviews.create({
        data: {
          rating: body.rating,
          comment: body.comment.trim(),
          user_id: authUserId,
          event_id: body.event_id,
          transaction_id: body.transaction_id,
        },
      });

      // 2) update trx status
      await tx.transactions.update({
        where: { transaction_id: body.transaction_id },
        data: { status: "REVIEW_DONE" },
      });

      // 3) update organizer avg + total
      const org = await tx.organizers.findUnique({
        where: { organizer_id: trx.events.organizer_id },
        select: {
          organizer_id: true,
          average_rating: true,
          total_reviews: true,
        },
      });

      if (!org) throw new ApiError("Organizer not found.", 404);

      const prevTotal = org.total_reviews ?? 0;
      const prevAvg = new Prisma.Decimal(org.average_rating ?? 0);

      const newTotal = prevTotal + 1;
      const newAvg = prevAvg
        .mul(prevTotal)
        .plus(body.rating)
        .div(newTotal)
        .toDecimalPlaces(2);

      await tx.organizers.update({
        where: { organizer_id: org.organizer_id },
        data: {
          total_reviews: { increment: 1 },
          average_rating: newAvg,
        },
      });

      return review.review_id;
    });

    // Fetch the review with user data after transaction completes
    const reviewWithUser = await this.prisma.reviews.findUnique({
      where: { review_id: result },
      include: {
        user: { select: { id: true, full_name: true, profile_image: true } },
      },
    });

    if (!reviewWithUser) {
      throw new ApiError("Failed to retrieve created review.", 500);
    }

    return {
      message: "Review created successfully!",
      data: reviewWithUser,
    };
  };

  getReviewsByEventId = async (eventId: string) => {
    const reviews = await this.prisma.reviews.findMany({
      where: { event_id: eventId },
      orderBy: { created_at: "desc" },
      include: {
        user: { select: { id: true, full_name: true, profile_image: true } },
      },
    });

    return reviews;
  };

  getReviewsByOrganizerId = async (organizerId: number, take: number = 6) => {
    const safeTake = Math.max(1, Math.min(6, take)); // cap max 6
    const safeOrganizerId = Number(organizerId);

    if (!Number.isInteger(safeOrganizerId) || safeOrganizerId < 1) {
      throw new ApiError("Invalid organizer ID", 400);
    }

    // Use raw query to avoid Prisma type conversion issues
    const reviews = await this.prisma.$queryRaw<
      Array<{
        review_id: bigint;
        rating: number;
        comment: string;
        created_at: Date;
        event_id: string;
        user_id: number;
        user_full_name: string;
        user_profile_image: string | null;
        user_created_at: Date;
        event_title: string;
      }>
    >`
      SELECT 
        r.review_id,
        r.rating,
        r.comment,
        r.created_at,
        r.event_id,
        r.user_id,
        u.full_name as user_full_name,
        u.profile_image as user_profile_image,
        u.created_at as user_created_at,
        e.title as event_title
      FROM reviews r
      INNER JOIN users u ON r.user_id = u.id
      INNER JOIN event e ON r.event_id = e.event_id
      WHERE e.organizer_id = ${safeOrganizerId}
      ORDER BY r.created_at DESC
      LIMIT ${safeTake}
    `;

    // Transform the results
    return reviews.map((review) => ({
      review_id: review.review_id.toString(),
      rating: review.rating,
      comment: review.comment,
      created_at: review.created_at,
      user: {
        id: review.user_id,
        full_name: review.user_full_name,
        profile_image: review.user_profile_image,
        created_at: review.user_created_at,
      },
      events: {
        event_id: review.event_id,
        title: review.event_title,
      },
    }));
  };
}