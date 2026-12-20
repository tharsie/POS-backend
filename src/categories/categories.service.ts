import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { TenantContextService } from '../common/tenant/tenant-context.service';
import { AccessTokenPayload } from '../common/types/authenticated-request';
import { CreateCategoryDto, UpdateCategoryDto } from './dto/category.dto';
import { AuditLogsService } from '../audit-logs/audit-logs.service';

@Injectable()
export class CategoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenant: TenantContextService,
    private readonly auditLogs: AuditLogsService,
  ) {}

  list(user: AccessTokenPayload) {
    const context = this.tenant.requireBusiness(user);
    return this.prisma.category.findMany({
      where: { businessId: context.businessId, isActive: true },
      include: { kitchenStation: true },
      orderBy: { name: 'asc' },
    });
  }

  async create(user: AccessTokenPayload, dto: CreateCategoryDto) {
    const context = this.tenant.requireBusiness(user);
    const category = await this.prisma.category.create({
      data: {
        businessId: context.businessId,
        name: dto.name,
        description: dto.description,
        kitchenStationId: dto.kitchenStationId || undefined,
        kotPrinterIp: dto.kotPrinterIp,
      },
      include: { kitchenStation: true },
    });
    await this.auditLogs.create({
      businessId: context.businessId,
      userId: context.userId,
      action: 'category.created',
      entityType: 'Category',
      entityId: category.id,
      newValues: dto,
    });
    return category;
  }

  async update(user: AccessTokenPayload, id: string, dto: UpdateCategoryDto) {
    const context = this.tenant.requireBusiness(user);
    const category = await this.prisma.category.findFirst({
      where: { id, businessId: context.businessId },
    });
    if (!category)
      throw new NotFoundException({ code: 'CATEGORY_NOT_FOUND', message: 'Category not found' });
    const updated = await this.prisma.category.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.description !== undefined ? { description: dto.description } : {}),
        ...(dto.kitchenStationId !== undefined ? { kitchenStationId: dto.kitchenStationId || null } : {}),
        ...(dto.kotPrinterIp !== undefined ? { kotPrinterIp: dto.kotPrinterIp } : {}),
      },
      include: { kitchenStation: true },
    });


    await this.auditLogs.create({
      businessId: context.businessId,
      userId: context.userId,
      action: 'category.updated',
      entityType: 'Category',
      entityId: id,
      previousValues: category,
      newValues: dto,
    });
    return updated;
  }

  async remove(user: AccessTokenPayload, id: string) {
    const context = this.tenant.requireBusiness(user);
    const category = await this.prisma.category.findFirst({
      where: { id, businessId: context.businessId },
    });
    if (!category) {
      throw new NotFoundException({ code: 'CATEGORY_NOT_FOUND', message: 'Category not found' });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.product.updateMany({
        where: { businessId: context.businessId, categoryId: id },
        data: { categoryId: null },
      });
      await tx.category.delete({ where: { id } });
      await this.auditLogs.create(
        {
          businessId: context.businessId,
          userId: context.userId,
          action: 'category.deleted',
          entityType: 'Category',
          entityId: id,
          previousValues: { name: category.name },
        },
        tx,
      );
    });

    return { deleted: true, id };
  }
}
