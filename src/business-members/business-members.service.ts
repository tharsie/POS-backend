import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { BusinessRole } from '@prisma/client';
import argon2 from 'argon2';
import { PrismaService } from '../database/prisma.service';
import { TenantContextService } from '../common/tenant/tenant-context.service';
import { AccessTokenPayload } from '../common/types/authenticated-request';
import { CreateStaffDto, UpdateStaffRoleDto } from './dto/staff.dto';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { UsersService } from '../users/users.service';

const SAFE_USER_SELECT = {
  id: true,
  fullName: true,
  email: true,
  phone: true,
  platformRole: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const;

@Injectable()
export class BusinessMembersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenant: TenantContextService,
    private readonly auditLogs: AuditLogsService,
    private readonly subscriptions: SubscriptionsService,
    private readonly users: UsersService,
  ) {}

  list(user: AccessTokenPayload) {
    const context = this.tenant.requireBusiness(user);
    return this.prisma.businessMember.findMany({
      where: { businessId: context.businessId },
      include: {
        user: { select: SAFE_USER_SELECT },
        branchMembers: { include: { branch: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async create(user: AccessTokenPayload, dto: CreateStaffDto) {
    const context = this.tenant.requireBusiness(user);
    await this.subscriptions.assertUserLimit(context.businessId);

    const uniqueBranchIds = Array.from(new Set(dto.branchIds));
    const branchCount = await this.prisma.branch.count({
      where: { businessId: context.businessId, id: { in: uniqueBranchIds }, isActive: true },
    });
    if (branchCount !== uniqueBranchIds.length) {
      throw new BadRequestException({
        code: 'BRANCH_INVALID',
        message: 'One or more branches are invalid',
      });
    }

    const email = this.users.normalizeEmail(dto.email);
    const existingUser = await this.prisma.user.findUnique({ where: { email } });
    if (existingUser) {
      const existingMember = await this.prisma.businessMember.findUnique({
        where: { userId_businessId: { userId: existingUser.id, businessId: context.businessId } },
      });
      if (existingMember?.status === 'ACTIVE') {
        throw new BadRequestException({
          code: 'STAFF_ALREADY_MEMBER',
          message: 'User is already an active member of this business',
        });
      }
      if (existingMember?.status === 'SUSPENDED') {
        throw new BadRequestException({
          code: 'STAFF_SUSPENDED_EXISTS',
          message: 'A suspended staff member with this email already exists in this business',
        });
      }
      throw new BadRequestException({
        code: 'AUTH_EMAIL_REGISTERED',
        message: 'An account with this email already exists',
      });
    }

    const passwordHash = await argon2.hash(dto.password);

    return this.prisma.$transaction(async (tx) => {
      const createdUser = await tx.user.create({
        data: {
          fullName: dto.fullName.trim(),
          email,
          phone: dto.phone?.trim() || null,
          passwordHash,
          isActive: true,
        },
      });

      const member = await tx.businessMember.create({
        data: {
          userId: createdUser.id,
          businessId: context.businessId,
          role: dto.role,
          status: 'ACTIVE',
          branchMembers: {
            createMany: {
              data: uniqueBranchIds.map((branchId) => ({ branchId })),
            },
          },
        },
        include: {
          user: { select: SAFE_USER_SELECT },
          branchMembers: { include: { branch: true } },
        },
      });

      await this.auditLogs.create(
        {
          businessId: context.businessId,
          userId: context.userId,
          action: 'staff.created',
          entityType: 'BusinessMember',
          entityId: member.id,
          newValues: {
            fullName: createdUser.fullName,
            email: createdUser.email,
            role: dto.role,
            branchIds: uniqueBranchIds,
          },
        },
        tx,
      );

      return member;
    });
  }

  async update(user: AccessTokenPayload, memberId: string, dto: UpdateStaffRoleDto) {
    const context = this.tenant.requireBusiness(user);
    if (
      memberId === context.businessMemberId &&
      dto.role !== undefined &&
      dto.role !== BusinessRole.OWNER
    ) {
      throw new ForbiddenException({
        code: 'STAFF_SELF_DEMOTE_FORBIDDEN',
        message: 'Owner cannot self-demote',
      });
    }
    const member = await this.prisma.businessMember.findFirst({
      where: { id: memberId, businessId: context.businessId },
      include: { user: true },
    });
    if (!member)
      throw new NotFoundException({ code: 'STAFF_NOT_FOUND', message: 'Staff member not found' });

    if (dto.branchIds?.length) {
      const branchCount = await this.prisma.branch.count({
        where: { id: { in: dto.branchIds }, businessId: context.businessId, isActive: true },
      });
      if (branchCount !== new Set(dto.branchIds).size) {
        throw new BadRequestException({
          code: 'BRANCH_INVALID',
          message: 'One or more branches are invalid',
        });
      }
    }

    const wantsUserUpdate =
      dto.fullName !== undefined ||
      dto.phone !== undefined ||
      (dto.password !== undefined && dto.password.trim().length > 0);

    if (wantsUserUpdate) {
      const membershipsCount = await this.prisma.businessMember.count({
        where: { userId: member.userId },
      });
      if (membershipsCount > 1) {
        throw new ForbiddenException({
          code: 'STAFF_SHARED_USER_FORBIDDEN',
          message: 'Cannot change profile or password for a user belonging to multiple businesses',
        });
      }
    }

    return this.prisma.$transaction(async (tx) => {
      if (wantsUserUpdate) {
        await tx.user.update({
          where: { id: member.userId },
          data: {
            ...(dto.fullName !== undefined && { fullName: dto.fullName.trim() }),
            ...(dto.phone !== undefined && { phone: dto.phone.trim() || null }),
            ...(dto.password && dto.password.trim().length > 0
              ? { passwordHash: await argon2.hash(dto.password) }
              : {}),
          },
        });
      }

      if (dto.role !== undefined) {
        await tx.businessMember.update({
          where: { id: memberId },
          data: { role: dto.role },
        });
      }

      if (dto.branchIds) {
        await tx.branchMember.deleteMany({ where: { businessMemberId: memberId } });
        await tx.branchMember.createMany({
          data: dto.branchIds.map((branchId) => ({ businessMemberId: memberId, branchId })),
          skipDuplicates: true,
        });
      }

      const updated = await tx.businessMember.findUniqueOrThrow({
        where: { id: memberId },
        include: {
          user: { select: SAFE_USER_SELECT },
          branchMembers: { include: { branch: true } },
        },
      });

      await this.auditLogs.create(
        {
          businessId: context.businessId,
          userId: context.userId,
          action: 'staff.updated',
          entityType: 'BusinessMember',
          entityId: memberId,
          previousValues: { role: member.role, fullName: member.user.fullName },
          newValues: {
            ...(dto.role !== undefined && { role: dto.role }),
            ...(dto.fullName !== undefined && { fullName: dto.fullName }),
            ...(dto.branchIds !== undefined && { branchIds: dto.branchIds }),
            ...(dto.password ? { passwordReset: true } : {}),
          },
        },
        tx,
      );
      return updated;
    });
  }

  async suspend(user: AccessTokenPayload, memberId: string) {
    const context = this.tenant.requireBusiness(user);
    if (memberId === context.businessMemberId) {
      throw new ForbiddenException({
        code: 'STAFF_SELF_SUSPEND_FORBIDDEN',
        message: 'Cannot suspend yourself',
      });
    }
    const member = await this.prisma.businessMember.findFirst({
      where: { id: memberId, businessId: context.businessId },
    });
    if (!member)
      throw new NotFoundException({ code: 'STAFF_NOT_FOUND', message: 'Staff member not found' });
    const updated = await this.prisma.businessMember.update({
      where: { id: memberId },
      data: { status: 'SUSPENDED' },
    });
    await this.auditLogs.create({
      businessId: context.businessId,
      userId: context.userId,
      action: 'staff.suspended',
      entityType: 'BusinessMember',
      entityId: memberId,
      previousValues: { status: member.status },
      newValues: { status: 'SUSPENDED' },
    });
    return updated;
  }

  async reactivate(user: AccessTokenPayload, memberId: string) {
    const context = this.tenant.requireBusiness(user);
    const member = await this.prisma.businessMember.findFirst({
      where: { id: memberId, businessId: context.businessId },
    });
    if (!member)
      throw new NotFoundException({ code: 'STAFF_NOT_FOUND', message: 'Staff member not found' });

    if (member.status === 'SUSPENDED') {
      await this.subscriptions.assertUserLimit(context.businessId);
    }

    const updated = await this.prisma.businessMember.update({
      where: { id: memberId },
      data: { status: 'ACTIVE' },
    });
    await this.auditLogs.create({
      businessId: context.businessId,
      userId: context.userId,
      action: 'staff.reactivated',
      entityType: 'BusinessMember',
      entityId: memberId,
      previousValues: { status: member.status },
      newValues: { status: 'ACTIVE' },
    });
    return updated;
  }
}
