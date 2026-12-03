import type { DepartmentRepositoryPort } from "../../../departments/application/ports/department.repository.port";
import type { DepartmentCaseRouting } from "../../../departments/domain/department-case-routing.entity";
import type { DepartmentRoutingService } from "../../../departments/application/services/department-routing.service";
import { resolveGeneralDepartment } from "../../../departments/application/services/general-department.helper";

/**
 * docs/spec/02_STATE_MACHINE.md §9 — resolución de departamento para casos.
 * Consulta primero el catálogo dinámico de enrutamiento (DepartmentRoutingService)
 * con fallback a los slugs estándar conocidos si no hubiera servicio inyectado.
 */
export class DepartmentResolverService {
  constructor(
    private readonly departmentRepo: DepartmentRepositoryPort,
    private readonly routingService?: DepartmentRoutingService,
  ) {}

  async resolveDepartmentId(workflowType: string, intent?: string): Promise<string | null> {
    if (this.routingService) {
      if (intent) {
        const byIntent = await this.routingService.resolveByIntent(intent);
        if (byIntent) {
          return byIntent.departmentId;
        }
      }
      return this.routingService.resolveDepartmentId(workflowType);
    }

    const candidateSlugsMap: Record<string, string[]> = {
      HOME_RELOCATION: ["traslados", "traslado", "soporte", "support", "atencion"],
      BILLING_BALANCE: ["cartera", "billing", "facturacion", "cobros", "pagos"],
      SUPPORT_INTERNET: ["support", "soporte", "soporte-tecnico", "tecnico"],
      SALES: ["sales", "ventas", "comercial"],
      SALES_PACKAGES: ["sales", "ventas", "comercial"],
      GENERAL_INQUIRY: ["general", "atencion", "atencion-al-cliente"],
      billing: ["cartera", "billing", "facturacion", "cobros", "pagos"],
      support: ["support", "soporte", "soporte-tecnico", "tecnico"],
      sales: ["sales", "ventas", "comercial"],
      general: ["general", "atencion", "atencion-al-cliente"],
    };

    const candidateSlugs =
      candidateSlugsMap[workflowType.toUpperCase()] ??
      candidateSlugsMap[workflowType] ??
      candidateSlugsMap[workflowType.toLowerCase()];

    if (candidateSlugs) {
      for (const slug of candidateSlugs) {
        const department = await this.departmentRepo.findBySlug(slug);
        if (department) {
          return department.id;
        }
      }
    }

    // Fallback universal a General: ningún caso sin coincidencia debe quedar sin departamento si existe General.
    const generalDept = await resolveGeneralDepartment(this.departmentRepo);
    return generalDept?.id ?? null;
  }

  async resolveBestRoutingForContext(params: {
    messageText: string;
    recentContextText?: string;
    preferredDepartmentId?: string | null;
    preferredWorkflowType?: string | null;
  }): Promise<DepartmentCaseRouting | null> {
    return this.routingService?.resolveBestRoutingForContext(params) ?? null;
  }

  getDepartmentSlug(departmentId: string): string | null {
    return this.routingService?.getDepartmentSlug(departmentId) ?? null;
  }

  getDepartmentName(departmentId: string): string | null {
    return this.routingService?.getDepartmentName(departmentId) ?? null;
  }
}
