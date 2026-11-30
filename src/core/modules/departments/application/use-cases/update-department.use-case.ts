import { businessError, validationError } from "../../../../../shared/errors/domain-errors";
import type { Logger } from "../../../../../shared/logging/logger";
import type { AuditRepositoryPort } from "../../../audit/application/ports/audit.repository.port";
import type { Department, DepartmentVisibility } from "../../domain/department.entity";
import type { DepartmentCaseRouting, DepartmentHandlingMode } from "../../domain/department-case-routing.entity";
import type { DepartmentRepositoryPort } from "../ports/department.repository.port";
import type { DepartmentRoutingService } from "../services/department-routing.service";

import { inferWorkflowType } from "../services/workflow-type-inference";

export type UpdateDepartmentCaseItem = {
  id?: string;
  label: string;
  description: string;
  intentKey?: string;
  handlingMode?: DepartmentHandlingMode;
  workflowType?: string;
  active?: boolean;
};

export type UpdateDepartmentInput = {
  departmentId: string;
  patch: {
    name?: string;
    slug?: string;
    description?: string | null;
    visibility?: DepartmentVisibility;
    maxConcurrentCases?: number;
    fallbackDepartmentId?: string | null;
    aiWaitingRescueMinutes?: number | null;
    active?: boolean;
    cases?: UpdateDepartmentCaseItem[];
  };
  actorId: string;
};

export type UpdateDepartmentDeps = {
  departmentRepo: DepartmentRepositoryPort;
  auditRepo: AuditRepositoryPort;
  routingService?: DepartmentRoutingService;
  logger: Logger;
};

export class UpdateDepartmentUseCase {
  constructor(private readonly deps: UpdateDepartmentDeps) {}

  async execute(input: UpdateDepartmentInput): Promise<Department & { cases?: DepartmentCaseRouting[] }> {
    const department = await this.deps.departmentRepo.findById(input.departmentId);
    if (!department) {
      throw validationError(`El departamento ${input.departmentId} no existe`);
    }

    if (input.patch.slug && input.patch.slug !== department.slug) {
      const existingSlug = await this.deps.departmentRepo.findBySlug(input.patch.slug);
      if (existingSlug) {
        throw businessError(`Ya existe otro departamento con el slug ${input.patch.slug}`);
      }
    }

    let resolvedFallbackId = input.patch.fallbackDepartmentId;
    if (resolvedFallbackId !== undefined) {
      const cleaned = resolvedFallbackId?.trim() || null;
      if (cleaned === department.id) {
        throw validationError("Un departamento no puede ser su propio departamento de respaldo");
      }
      if (cleaned) {
        const fallbackDept = await this.deps.departmentRepo.findById(cleaned);
        if (!fallbackDept || !fallbackDept.active) {
          throw validationError("El departamento de respaldo seleccionado no existe o está inactivo");
        }
      }
      resolvedFallbackId = cleaned;
    }

    const updated = await this.deps.departmentRepo.update(department.id, {
      name: input.patch.name,
      slug: input.patch.slug,
      description: input.patch.description,
      visibility: input.patch.visibility,
      maxConcurrentCases: input.patch.maxConcurrentCases,
      fallbackDepartmentId: resolvedFallbackId,
      aiWaitingRescueMinutes: input.patch.aiWaitingRescueMinutes,
      active: input.patch.active,
    });

    if (input.patch.cases && Array.isArray(input.patch.cases)) {
      const slug = updated.slug;

      const existingCases = await this.deps.departmentRepo.listRoutings(department.id);
      const existingByIntent = new Map(existingCases.map((c) => [c.intentKey, c]));

      // Resolver intents y asociar id si coincide con uno existente por intent_key
      const resolvedCases = input.patch.cases.map((item) => {
        const normalizedLabel = item.label
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/^_+|_+$/g, "");
        const rawIntent = item.intentKey?.trim() || `${slug}.${normalizedLabel}`;
        const matchedExisting = !item.id ? existingByIntent.get(rawIntent) : undefined;
        const resolvedId = item.id ?? matchedExisting?.id;

        return {
          ...item,
          id: resolvedId,
          rawIntent,
        };
      });

      // Sincronizar casos: eliminar los que existían pero fueron quitados del formulario
      const incomingIds = new Set(
        resolvedCases.filter((c) => c.id).map((c) => c.id!),
      );
      for (const existing of existingCases) {
        if (!incomingIds.has(existing.id)) {
          await this.deps.departmentRepo.deleteRouting(existing.id);
        }
      }

      for (const item of resolvedCases) {
        const resolvedWorkflowType = inferWorkflowType(
          slug,
          updated.name,
          item.label,
          item.description,
          item.rawIntent,
          item.workflowType,
        );

        if (item.id) {
          await this.deps.departmentRepo.updateRouting(item.id, {
            label: item.label,
            description: item.description,
            intentKey: item.rawIntent,
            handlingMode: item.handlingMode,
            workflowType: resolvedWorkflowType,
            active: item.active,
          });
        } else {
          await this.deps.departmentRepo.createRouting({
            departmentId: department.id,
            intentKey: item.rawIntent,
            label: item.label,
            description: item.description,
            handlingMode: item.handlingMode ?? "ai_assisted",
            workflowType: resolvedWorkflowType,
            active: item.active ?? true,
          });
        }
      }
    }

    if (this.deps.routingService) {
      await this.deps.routingService.invalidateCache();
    }

    const currentCases = await this.deps.departmentRepo.listRoutings(department.id);

    await this.deps.auditRepo.record({
      action: "DEPARTMENT_UPDATED",
      category: "data_change",
      resourceType: "department",
      resourceId: department.id,
      actorId: input.actorId,
      departmentId: department.id,
      beforeState: {
        name: department.name,
        slug: department.slug,
        visibility: department.visibility,
        maxConcurrentCases: department.maxConcurrentCases,
        fallbackDepartmentId: department.fallbackDepartmentId ?? null,
        aiWaitingRescueMinutes: department.aiWaitingRescueMinutes ?? null,
        active: department.active,
      },
      afterState: {
        name: updated.name,
        slug: updated.slug,
        visibility: updated.visibility,
        maxConcurrentCases: updated.maxConcurrentCases,
        fallbackDepartmentId: updated.fallbackDepartmentId ?? null,
        aiWaitingRescueMinutes: updated.aiWaitingRescueMinutes ?? null,
        active: updated.active,
      },
      metadata: {
        departmentName: updated.name,
        ...input.patch,
      },
    });

    this.deps.logger.info({ departmentId: department.id, actorId: input.actorId }, "departamento actualizado");

    return {
      ...updated,
      cases: currentCases,
    };
  }
}
