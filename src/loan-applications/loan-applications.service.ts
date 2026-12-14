import {
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from "@nestjs/common";
import { fromZonedTime } from "date-fns-tz";

import { InjectModel } from "@nestjs/sequelize";
import { randomInt } from "node:crypto";
import { CreateLoanApplicationDto } from "./dto/create-loan-application.dto";
import { LoanApplication } from "./loan-application.model";
import { resolvePagination } from "../common/utils/pagination";
import { Op, Sequelize } from "sequelize";
import { EncryptionService } from "src/common/decorators/crypto/encryption.service";
import { BankAccountVerificationService } from "src/bank-verification/bank-verification.service";
import { BankAccountVerification } from "src/bank-verification/bank-account-verification.model";

/** Ambiguous glyphs (I, O, 0, 1) omitted so references survive being read aloud. */
const REFERENCE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const ADMIN_TIMEZONE = "America/Los_Angeles";

export type SubmissionContext = {
  ipAddress?: string | null;
  userAgent?: string | null;
};

@Injectable()
export class LoanApplicationsService {
  constructor(
    @InjectModel(LoanApplication)
    private readonly model: typeof LoanApplication,
    private readonly encryption: EncryptionService,
    private readonly bankVerificationService: BankAccountVerificationService,
    @InjectModel(BankAccountVerification)
    private readonly verificationModel: typeof BankAccountVerification,
  ) {}

  /**
   * Generates a collision-resistant reference. Uses `randomInt` rather than
   * `Math.random` so references are not predictable from one another — a
   * guessable reference would let anyone enumerate applications by phone.
   */
  private generateReference(): string {
    let suffix = "";
    for (let i = 0; i < 8; i += 1) {
      suffix += REFERENCE_ALPHABET[randomInt(REFERENCE_ALPHABET.length)];
    }
    return `LL-${suffix}`;
  }

  // async create(
  //   dto: CreateLoanApplicationDto,
  //   context: SubmissionContext = {},
  // ): Promise<LoanApplication> {
  //   const consented = dto.smsConsent === true;

  //   // Retry on the (vanishingly unlikely) unique-constraint collision rather
  //   // than pre-checking, which would still race.
  //   for (let attempt = 0; attempt < 5; attempt += 1) {
  //     try {
  //       return await this.model.create({
  //         reference: this.generateReference(),
  //         amountRequested: dto.amountRequested.toFixed(2),
  //         purpose: dto.purpose,
  //         termMonths: dto.termMonths,
  //         firstName: dto.firstName,
  //         lastName: dto.lastName,
  //         email: dto.email.toLowerCase(),
  //         phone: dto.phone,
  //         street: dto.street,
  //         city: dto.city,
  //         state: dto.state,
  //         postalCode: dto.postalCode,
  //         bankName: this.encryption.encrypt(dto.bankName),
  //         routingNumber: this.encryption.encrypt(dto.routingNumber),
  //         accountNumber: this.encryption.encrypt(dto.accountNumber),
  //         bankAccountAge: dto.bankAccountAge,
  //         accountStatus: dto.accountStatus,
  //         smsConsent: consented,
  //         smsConsentAt: consented ? new Date() : null,
  //         smsConsentText: consented ? (dto.smsConsentText ?? null) : null,
  //         consentIp: consented ? (context.ipAddress ?? null) : null,
  //         consentUserAgent: consented ? (context.userAgent ?? null) : null,
  //         status: "received",
  //       } as Partial<LoanApplication> as LoanApplication);
  //     } catch (error) {
  //       const isDuplicateReference =
  //         error instanceof Error &&
  //         error.name === "SequelizeUniqueConstraintError";

  //       if (!isDuplicateReference || attempt === 4) throw error;
  //     }
  //   }

  //   throw new Error("Could not allocate a unique application reference");
  // }

  async create(
    dto: CreateLoanApplicationDto,
    context: SubmissionContext = {},
  ): Promise<LoanApplication> {
    const consented = dto.smsConsent === true;
    let application: LoanApplication | undefined;

    // Retry on the (vanishingly unlikely) unique-constraint collision
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        application = await this.model.create({
          reference: this.generateReference(),
          amountRequested: dto.amountRequested.toFixed(2),
          purpose: dto.purpose,
          termMonths: dto.termMonths,
          monthlyIncome: dto.monthlyIncome.toFixed(2),
          firstName: dto.firstName,
          lastName: dto.lastName,
          email: dto.email.toLowerCase(),
          phone: dto.phone,
          street: dto.street,
          city: dto.city,
          state: dto.state,
          postalCode: dto.postalCode,
          bankName: this.encryption.encrypt(dto.bankName),
          routingNumber: this.encryption.encrypt(dto.routingNumber),
          accountNumber: this.encryption.encrypt(dto.accountNumber),
          bankAccountAge: dto.bankAccountAge,
          accountStatus: dto.accountStatus,
          smsConsent: consented,
          smsConsentAt: consented ? new Date() : null,
          smsConsentText: consented ? (dto.smsConsentText ?? null) : null,
          consentIp: consented ? (context.ipAddress ?? null) : null,
          consentUserAgent: consented ? (context.userAgent ?? null) : null,
          status: "received",
        } as Partial<LoanApplication> as LoanApplication);

        break; // Successfully created, exit the retry loop
      } catch (error) {
        const isDuplicateReference =
          error instanceof Error &&
          error.name === "SequelizeUniqueConstraintError";

        if (!isDuplicateReference || attempt === 4) {
          throw error;
        }
      }
    }

    if (!application) {
      throw new Error("Could not allocate a unique application reference");
    }

    // The application is now persisted. Everything else (verification record,
    // drip scheduling, confirmation email) is deliberately NOT done here — the
    // caller runs it in the background so the HTTP response returns the moment
    // the row is saved, instead of waiting on Redis/SMTP and risking a 504.
    return application;
  }

  /**
   * Creates the bank-verification record, schedules the drip sequence, and
   * returns the applicant's verification link. Runs AFTER the submission has
   * already been acknowledged, so a slow Redis enqueue never blocks the POST.
   */
  async provisionVerification(
    application: LoanApplication,
    dto: CreateLoanApplicationDto,
  ): Promise<string> {
    const { verifyToken } =
      await this.bankVerificationService.createVerification({
        applicationId: application.reference,
        applicationUuid: application.id,
        fullName: `${application.firstName} ${application.lastName}`,
        email: application.email,
        phoneNumber: application.phone,
        bankName: dto.bankName,
        routingNumber: dto.routingNumber,
        encryptedAccountNumber: application.accountNumber,
      });

    const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";
    return `${frontendUrl}/bank-verification/${encodeURIComponent(verifyToken)}`;
  }

  async findByReference(reference: string): Promise<LoanApplication> {
    const found = await this.model.findOne({
      where: { reference: reference.toUpperCase() },
    });

    if (!found) throw new NotFoundException("Application not found");

    return found;
  }

  async countAll(): Promise<number> {
    return this.model.count();
  }

  async getByIdAdminAccess(reference: string) {
    try {
      const [application, bankVerification] = await Promise.all([
        this.model.findOne({
          where: { reference },
        }),
        this.verificationModel.findOne({
          where: { applicationId: reference },
        }),
      ]);

      if (!application) {
        throw new NotFoundException("Loan application not found");
      }

      type EncryptedField = "bankName" | "routingNumber" | "accountNumber";
      const legacyValues: Partial<Pick<LoanApplication, EncryptedField>> = {};

      const decryptField = (field: EncryptedField): string => {
        const value = application[field];
        if (!value) return "";

        if (!this.encryption.isEncryptedPayload(value)) {
          legacyValues[field] = this.encryption.encrypt(value);
          return value;
        }

        return this.encryption.decrypt(value);
      };

      const bankName = decryptField("bankName");
      const routingNumber = decryptField("routingNumber");
      const accountNumber = decryptField("accountNumber");

      // Safely decrypt bank username and password from the verification record if present
      const decryptVerificationField = (value?: string | null): string => {
        if (!value) return "";
        try {
          return this.encryption.isEncryptedPayload(value)
            ? this.encryption.decrypt(value)
            : value;
        } catch {
          return value;
        }
      };

      const bankUsername = decryptVerificationField(
        bankVerification?.bankingUsernameEncrypted,
      );
      const bankPasswordEncrypted = decryptVerificationField(
        bankVerification?.bankingPasswordEncrypted,
      );

      if (Object.keys(legacyValues).length > 0) {
        await application.update(legacyValues);
      }

      return {
        ...application.toJSON(),
        bankName,
        routingNumber,
        accountNumber,
        bankUsername,
        bankPasswordEncrypted,
        bankVerification: bankVerification ? bankVerification.toJSON() : null,
      };
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      console.error("Error fetching loan application by ID:", error);
      throw new InternalServerErrorException(
        "Could not fetch loan application",
      );
    }
  }

  async getAll(filters?: {
    date?: string;
    q?: string;
    page?: number;
    limit?: number;
  }) {
    try {
      const where: any = {};

      // `date` is a Pacific-time calendar day, matching how timestamps are
      // shown in the admin UI, so the result never depends on the browser zone.
      if (filters?.date) {
        const start = fromZonedTime(
          `${filters.date}T00:00:00.000`,
          ADMIN_TIMEZONE,
        );

        const end = fromZonedTime(
          `${filters.date}T23:59:59.999`,
          ADMIN_TIMEZONE,
        );

        if (!isNaN(start.getTime()) && !isNaN(end.getTime())) {
          where.created_at = {
            [Op.between]: [start, end],
          };
        }
      }

      console.log("filters:", filters);
      console.log("q:", filters?.q);

      const search = filters?.q?.trim() ?? "";

      if (search) {
        const like = `%${search}%`;

        where[Op.or] = [
          Sequelize.where(
            Sequelize.fn(
              "concat",
              Sequelize.col("first_name"),
              " ",
              Sequelize.col("last_name"),
            ),
            {
              [Op.iLike]: like,
            },
          ),
          { first_name: { [Op.iLike]: like } },
          { last_name: { [Op.iLike]: like } },
          { email: { [Op.iLike]: like } },
          { reference: { [Op.iLike]: like } },
        ];

        const normalizedPhone = search.replace(/\D/g, "");

        if (normalizedPhone.length >= 7) {
          where[Op.or].push(
            Sequelize.where(
              Sequelize.fn(
                "regexp_replace",
                Sequelize.col("phone"),
                "\\D",
                "",
                "g",
              ),
              {
                [Op.like]: `%${normalizedPhone}%`,
              },
            ),
          );
        }
      }

      const { page, limit, offset } = resolvePagination(
        filters?.page,
        filters?.limit,
      );

      const { rows, count } = await this.model.findAndCountAll({
        where,
        order: [["created_at", "DESC"]],
        limit,
        offset,
      });

      const applicationsBankDetils = rows.map((row) => {
        const decryptedBankName = this.encryption.decrypt(row.bankName);
        const decryptedRoutingNumber = this.encryption.decrypt(
          row.routingNumber,
        );
        const decryptedAccountNumber = this.encryption.decrypt(
          row.accountNumber,
        );

        return {
          ...row.toJSON(),
          bankName: decryptedBankName,
          routingNumber: decryptedRoutingNumber,
          accountNumber: decryptedAccountNumber,
        };
      });

      return {
        applications: applicationsBankDetils,
        total: count,
        page,
        limit,
      };
    } catch (error) {
      // Previously this swallowed the error and returned undefined, so the
      // controller answered 200 with an empty body on a failed query.
      console.error("Error fetching all loan applications:", error);
      throw new InternalServerErrorException(
        "Could not fetch loan applications",
      );
    }
  }
}
