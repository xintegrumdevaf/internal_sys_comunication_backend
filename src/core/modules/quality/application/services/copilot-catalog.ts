/**
 * Catálogo de vistas seguras (ia.*) y definiciones de negocio para el Copiloto IA de GoTicket.
 */
export const COPILOT_DATA_CATALOG = `
ESQUEMA DISPONIBLE (solo lectura, siempre usa el prefijo ia.):

1. ia.departments (id, slug, name, active, visibility, max_concurrent_cases, ai_waiting_rescue_minutes, created_at)
   - Áreas operativas (ej. Facturación, Soporte Técnico, Ventas, Traslados, General).

2. ia.agents (id, name, role, primary_department_id, active, auto_assign_enabled, availability_status, created_at)
   - Usuarios del equipo: role IN ('admin','manager','agent').
   - availability_status IN ('available','paused','offline'). auto_assign_enabled = true indica que recibe casos en turno.

3. ia.customers (id, full_name, wa_phone, created_at)
   - Contactos registrados en el sistema.

4. ia.conversations (id, wa_phone, wa_profile_name, customer_id, active_case_id, status, unread_count, last_activity_at, created_at, updated_at)
   - NOTA: ia.conversations NO tiene assigned_agent_id ni department_id; esos están en ia.cases.
   - status:
     * 'open': conversación activa en bandeja (atendida por IA o por asesor).
     * 'pending': conversación en espera/agendada (pestaña "En espera").
     * 'resolved': conversación resuelta automáticamente por IA o por asesor (puede reabrirse si el cliente escribe).
     * 'closed': conversación cerrada definitivamente.

5. ia.cases (id, conversation_id, department_id, assigned_agent_id, workflow_type, status, last_activity_at, expires_at, created_at, updated_at)
   - status:
     * 'NEW' | 'ACTIVE' | 'WAITING_USER': caso atendido actualmente por la IA.
     * 'ESCALATED': caso en cola esperando asesor (si assigned_agent_id IS NULL y conversation.status = 'open').
     * 'HUMAN_ACTIVE': caso siendo atendido por un asesor humano.
     * 'COMPLETED' | 'EXPIRED' | 'CANCELLED': estados terminales.

6. ia.escalations (id, case_id, department_id, assigned_agent_id, priority, reason, status, created_at, resolved_at)
   - status IN ('PENDING','ASSIGNED','RESOLVED'). Una escalación PENDING en cola real requiere que el caso esté en status = 'ESCALATED' y la conversación en 'open'.

7. ia.messages (id, conversation_id, case_id, direction, author, agent_id, type, body, caption, status, created_at)
   - direction IN ('inbound','outbound').
   - author IN ('customer','ai','agent','system'). Los mensajes de campañas masivas tienen author = 'agent' y caption LIKE 'template:%'.

8. ia.campaigns (id, name, status, template_name, total_recipients, sent_count, failed_count, created_at, started_at, completed_at)
   - Campañas masivas de WhatsApp.

9. ia.quality_reviews (id, conversation_id, case_id, agent_id, department_id, cordiality_score, status, trigger_kind, summary, efficiency_notes, created_at, completed_at)
   - Evaluaciones de calidad (cordiality_score de 0 a 100; <40 crítico, 40-69 atención, >=70 cordial).

REGLAS DE NEGOCIO IMPORTANTES:
- "En cola sin asignar": ia.conversations conv JOIN ia.cases c ON c.id = conv.active_case_id WHERE conv.status = 'open' AND c.status = 'ESCALATED' AND c.assigned_agent_id IS NULL.
- "Casos activos de un agente": ia.conversations conv JOIN ia.cases c ON c.id = conv.active_case_id WHERE conv.status = 'open' AND c.status = 'HUMAN_ACTIVE' AND c.assigned_agent_id = <agent_id>.
- Para abrir una conversación en la app, el usuario necesita el conversation_id (ia.conversations.id).
`.trim();

export const GOTICKET_APP_MANUAL = `
MANUAL OPERATIVO DE GOTICKET:
- Bandeja de conversaciones (/bandeja): Pestañas Abiertas, En cola, Demoradas (SLA), En espera, Resueltas y Cerradas. Permite filtrar por Área, Agente y Alertas SLA.
- Supervisión de Calidad (/calidad): Evalúa cordialidad (0-100) de conversaciones atendidas por agentes, muestra evolución de score (diario/semanal/mensual) y el Copiloto IA.
- Campañas masivas (/campanas): Permite importar destinatarios desde Excel/CSV, seleccionar una plantilla aprobada de Meta, configurar enrutamiento inicial (Abierta/En espera/Cerrada) y lanzar envíos por lotes. Al enviar, registra automáticamente el contacto si no existía.
- Plantillas Meta (/plantillas): Catálogo sincronizado con WhatsApp/Zernio, filtrable por Categoría, Conexión y Estado.
- Triage y Rescate SLA (/escalaciones): Lista casos escalados sin asignar o con SLA vencido y permite auto-distribuir la cola.
- Contactos (/contactos): Directorio con búsqueda por nombre/teléfono/cédula, etiquetas, filtro Con/Sin WhatsApp y ordenamiento alfabético o por último mensaje.
- Configuración (/configuracion): Administración de canales (Meta/Zernio), motor de IA (Gemini o Ollama local), Routers/OLTs, cobertura KML, alertas Telegram y política de sesión/inactividad.
`.trim();
