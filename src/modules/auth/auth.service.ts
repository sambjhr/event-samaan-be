import { sign } from "jsonwebtoken";
import { Prisma } from "@prisma/client";
import { BASE_URL_FE } from "../../config/env";
import { ApiError } from "../../utils/api-error";
import { comparePassword, hashPassword } from "../../utils/password";
import { PrismaService } from "../prisma/prisma.service";
import { ForgotPasswordDTO } from "./dto/forgot-password.dto";
import { LoginDTO } from "./dto/login.dto";
import { RegisterDTO } from "./dto/register.dto";
import { ResetPasswordDTO } from "./dto/reset-password.dto";
import { MailService } from "../mail/email.service";

function addMonths(date: Date, months: number) {
  const d = new Date(date);
  d.setMonth(d.getMonth() + months);
  return d;
}

export class AuthService {
  prisma: PrismaService;
  mailService: MailService;

  constructor() {
    this.prisma = new PrismaService();
    this.mailService = new MailService();
  }

  /**
   * Calculate effective balance for a user
   * Balance: sum(active earn/referral) + sum(all redeem)
   */
  private getEffectiveBalanceTx = async (
    tx: Prisma.TransactionClient,
    userId: number
  ) => {
    const now = new Date();

    const [posAgg, redeemAgg] = await Promise.all([
      tx.points.aggregate({
        where: {
          user_id: userId,
          source: { in: ["EARN", "REFERRAL"] },
          expires_at: { gt: now },
        },
        _sum: { amount: true },
      }),
      tx.points.aggregate({
        where: {
          user_id: userId,
          source: "REDEEM",
        },
        _sum: { amount: true },
      }),
    ]);

    const pos = posAgg._sum.amount ? new Prisma.Decimal(posAgg._sum.amount).toNumber() : 0;
    const redeem = redeemAgg._sum.amount ? new Prisma.Decimal(redeemAgg._sum.amount).toNumber() : 0; // negatif
    const bal = pos + redeem;

    return Math.max(0, bal);
  };

  register = async (body: RegisterDTO) => {
    const user = await this.prisma.user.findFirst({
      where: { email: body.email },
    });

    if (user) throw new ApiError("email already exist", 400);

    const hashedPassword = await hashPassword(body.password);

    const DEFAULT_ROLE_ID = 3;

    // Generate a unique referral code for the new user
    const generateUniqueReferralCode = async (): Promise<string> => {
      let code: string;
      let isUnique = false;
      
      while (!isUnique) {
        // Generate a random 8-character alphanumeric code
        code = Math.random().toString(36).substring(2, 10).toUpperCase();
        const existing = await this.prisma.user.findFirst({
          where: { referral_code: code },
        });
        if (!existing) {
          isUnique = true;
        }
      }
      return code!;
    };

    // Generate a unique coupon code
    const generateUniqueCouponCode = async (tx: Prisma.TransactionClient): Promise<string> => {
      let code: string;
      let isUnique = false;
      
      while (!isUnique) {
        // Generate a random 10-character alphanumeric code
        code = `REF${Math.random().toString(36).substring(2, 10).toUpperCase()}`;
        const existing = await tx.coupons.findFirst({
          where: { code: code },
        });
        if (!existing) {
          isUnique = true;
        }
      }
      return code!;
    };

    // Generate a unique discount name
    const generateUniqueDiscountName = async (tx: Prisma.TransactionClient): Promise<string> => {
      let name: string;
      let isUnique = false;
      
      while (!isUnique) {
        // Generate a unique discount name
        name = `Referral Bonus ${Date.now()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
        const existing = await tx.coupons.findFirst({
          where: { discount_name: name },
        });
        if (!existing) {
          isUnique = true;
        }
      }
      return name!;
    };

    // Find referrer if referral_code is provided
    let referrer_id: number | undefined;
    if (body.referral_code) {
      const referrer = await this.prisma.user.findFirst({
        where: { referral_code: body.referral_code },
        select: { id: true },
      });
      if (referrer) {
        referrer_id = referrer.id;
      }
    } else if (body.referrer_id) {
      // Also support direct referrer_id if provided
      referrer_id = body.referrer_id;
    }

    const newReferralCode = await generateUniqueReferralCode();

    // Use transaction to ensure user creation, point creation, and coupon creation are atomic
    const result = await this.prisma.$transaction(async (tx) => {
      // Create the new user
      const user = await tx.user.create({
        data: {
          full_name: body.name,
          email: body.email,
          password: hashedPassword,
          phone_number: body.phone_number,
          role_id: DEFAULT_ROLE_ID,
          referral_code: newReferralCode,
          referrer_id: referrer_id,
        },
      });

      let couponInfo: {
        code: string;
        discount_amount: number;
        expires_at: Date;
        event_ids: string[];
      } | null = null;

      // If user registered with a valid referral code:
      if (referrer_id) {
        const referralPointsAmount = 10000;
        const now = new Date();
        const expiresAt = addMonths(now, 3); // Points expire in 3 months

        // 1. Give points to the referrer (owner of the referral code)
        await tx.points.create({
          data: {
            user_id: referrer_id,
            amount: new Prisma.Decimal(referralPointsAmount),
            source: "REFERRAL",
            expires_at: expiresAt,
            transaction_id: null, // REFERRAL points don't need transaction_id
          },
        });

        // Update referrer balance
        const referrerBalance = await this.getEffectiveBalanceTx(tx, referrer_id);
        await tx.user.update({
          where: { id: referrer_id },
          data: { points_balance: new Prisma.Decimal(referrerBalance) },
        });

        // 2. Create coupon discount 10000 for the new registrant
        // Find all active events (events that haven't ended yet) to create coupons for
        const activeEvents = await tx.event.findMany({
          where: {
            end_date: { gte: now }, // Only events that haven't ended
          },
          select: {
            event_id: true,
            organizer_id: true,
          },
          take: 10, // Limit to first 10 events to avoid creating too many coupons
        });

        if (activeEvents.length > 0) {
          const couponCode = await generateUniqueCouponCode(tx);
          const baseDiscountName = await generateUniqueDiscountName(tx);
          const couponExpiresAt = addMonths(now, 6); // Coupon expires in 6 months
          
          // Use a default image URL (placeholder) or you can upload a default image
          const defaultCouponImage = process.env.DEFAULT_COUPON_IMAGE_URL || "https://placehold.co/400x200?text=Referral+Coupon";

          const eventIds: string[] = [];

          // Create coupon for each active event
          // Use the same coupon code for all events so user can use it on any event
          for (let i = 0; i < activeEvents.length; i++) {
            const event = activeEvents[i];
            const discountName = i === 0 ? baseDiscountName : `${baseDiscountName}-${i + 1}`;
            
            await tx.coupons.create({
              data: {
                code: couponCode, // Same code for all events
                discount_name: discountName,
                discount_amount: new Prisma.Decimal(10000),
                quota: BigInt(1), // Single use coupon per event
                expires_at: couponExpiresAt,
                event_id: event.event_id,
                organizer_id: event.organizer_id,
                image: defaultCouponImage,
              },
            });

            eventIds.push(event.event_id);
          }

          couponInfo = {
            code: couponCode,
            discount_amount: 10000,
            expires_at: couponExpiresAt,
            event_ids: eventIds,
          };
        } else {
          // If no active events, create coupon for the most recent event
          const latestEvent = await tx.event.findFirst({
            orderBy: { created_at: "desc" },
            select: {
              event_id: true,
              organizer_id: true,
            },
          });

          if (latestEvent) {
            const couponCode = await generateUniqueCouponCode(tx);
            const discountName = await generateUniqueDiscountName(tx);
            const couponExpiresAt = addMonths(now, 6);
            
            const defaultCouponImage = process.env.DEFAULT_COUPON_IMAGE_URL || "https://placehold.co/400x200?text=Referral+Coupon";

            await tx.coupons.create({
              data: {
                code: couponCode,
                discount_name: discountName,
                discount_amount: new Prisma.Decimal(10000),
                quota: BigInt(1),
                expires_at: couponExpiresAt,
                event_id: latestEvent.event_id,
                organizer_id: latestEvent.organizer_id,
                image: defaultCouponImage,
              },
            });

            couponInfo = {
              code: couponCode,
              discount_amount: 10000,
              expires_at: couponExpiresAt,
              event_ids: [latestEvent.event_id],
            };
          }
        }
      }

      return { user, coupon: couponInfo };
    });

    const response: {
      message: string;
      coupon?: {
        code: string;
        discount_amount: number;
        expires_at: Date;
        event_ids: string[];
      };
    } = { message: "register success" };

    if (result.coupon) {
      response.coupon = result.coupon;
    }

    return response;
  };

  login = async (body: LoginDTO) => {
    const user = await this.prisma.user.findFirst({
      where: { email: body.email },
      include: { role: true },
    });

    if (!user) throw new ApiError("Invalid credentials", 400);

    const isPasswordMatch = await comparePassword(body.password, user.password);

    if (!isPasswordMatch) throw new ApiError("Invalid credentials", 400);

    // Include role name in JWT payload (convert to uppercase to match router checks)
    // Exclude the nested role object and password, add role as string
    const { password: _, role: roleRelation, ...userWithoutPasswordAndRole } = user;
    const payload = {
      ...userWithoutPasswordAndRole,
      role: user.role.role_name.toUpperCase(),
    };
    const accessToken = sign(payload, process.env.JWT_SECRET!, {
      expiresIn: "2h",
    });

    const { password, ...userWithoutPassword } = user;
    return { ...userWithoutPassword, accessToken };
  };

  forgotPassword = async (body: ForgotPasswordDTO) => {
    const user = await this.prisma.user.findFirst({
      where: { email: body.email },
    });

    if (!user) throw new ApiError("User not found", 404);

    const payload = { id: user.id };
    const accessToken = sign(payload, process.env.JWT_SECRET_RESET!, {
      expiresIn: "15m",
    });

    await this.mailService.sendEmail(
      body.email,
      "Forgot Password",
      "forgot-password",
      {
        resetUrl: `${BASE_URL_FE}/reset-password/${accessToken}`,
      }
    );

    return { message: "send email success" };
  };

  resetPassword = async (body: ResetPasswordDTO, authUserId: number) => {
    const hashedPassword = await hashPassword(body.password);

    await this.prisma.user.update({
      where: { id: authUserId },
      data: { password: hashedPassword },
    });

    return { message: "reset password success" };
  };
}