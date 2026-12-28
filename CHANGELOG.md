# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Fixed
- **Reintento selectivo de análisis fallidos (`quality-review.repository.port.ts`, `quality-review.repository.pg.ts`, `batch-enqueue-quality-reviews.use-case.ts`, `quality.router.ts`)**:
  - Agregado parámetro opcional `onlyFailed` en `POST /api/quality/reanalyze-all` y `resetReviewsForReanalysis` para reencolar exclusivamente los análisis en estado `failed` del período y filtros activos sin reiniciar los ya evaluados.
- **Placeholders SQL en reanálisis de calidad por período (`quality-review.repository.pg.ts`)**:
  - Corregido `resetReviewsForReanalysis` agregando el prefijo `$` faltante en los parámetros SQL (`$${values.length}`), evitando el error `500 operator does not exist: timestamp with time zone >= integer` al ejecutar `POST /api/quality/reanalyze-all`.

### Added & Changed
- **Endpoint público de estado de IA para todos los roles (`system-settings.service.ts`, `settings.router.ts`)**:
  - Agregado `GET /api/settings/ai-status` (autenticado para `admin`, `manager` y `agent`) y `getPublicAiStatus()` con caché de 60s (invalidado al guardar ajustes de IA) para reportar conectividad real, proveedor y modelo activo sin exponer secretos.
- **Cobertura completa y respuesta garantizada del Copiloto IA (`0061_copilot_ia_extended_views.sql`, `copilot-catalog.ts`, `query-quality-copilot.use-case.ts`, `container.ts`)**:
  - Agregadas vistas `ia.quality_findings`, `ia.quality_coaching_notes`, `ia.tags`, `ia.customer_tags` y columnas de progreso/error (`messages_total`, `messages_analyzed`, `error_message`, `started_at`) en `ia.quality_reviews`.
  - Agregada regla de contingencia para consultar fuentes alternativas (`ia.messages`, `ia.cases`, `ia.conversations`, `ia.escalations`, `ia.campaigns`, `ia.tags`) cuando existan evaluaciones de calidad fallidas o incompletas.
  - Agregada la herramienta `reintentar_analisis_fallidos` (`soloFallidos` opcional) y paso final de síntesis sin herramientas (`callLlm(..., false)`) para garantizar que nunca quede sin respuesta al agotar `MAX_STEPS`.
- **Filtro por rango de fechas en conversaciones e índices de rendimiento (`0060_conversation_activity_indexes.sql`, `conversation.repository.port.ts`, `conversation.repository.pg.ts`, `list-conversations.use-case.ts`, `conversations.router.ts`)**:
  - Agregados índices `idx_conversation_status_last_activity (status, last_activity_at DESC)` e `idx_conversation_last_activity (last_activity_at DESC)` en PostgreSQL para acelerar consultas históricas mediante Index Range Scan.
  - Agregados parámetros opcionales `from` y `to` (ISO) en `GET /api/conversations` y `GET /api/conversations/counts` filtrando por `c.last_activity_at`.
- **AI Gateway Multi-Proveedor, Verificación Dinámica de Modelos y Copiloto IA Conectado (`system-settings.entity.ts`, `system-settings.service.ts`, `openai-compatible-adapter.ts`, `anthropic-adapter.ts`, `dynamic-ai-provider.ts`, `query-quality-copilot.use-case.ts`, `container.ts`)**:
  - *Multi-proveedor real*: ampliado `AiProviderTypeSchema` y `AiProviderSettingsSchema` para soportar `gemini`, `ollama`, `openai`, `anthropic`, `openrouter`, `groq`, `deepseek` y `local_openai` (LM Studio / vLLM / llama.cpp), con enmascaramiento (`maskSecret`) y merge seguro de API keys.
  - *Adaptadores reales*: implementados `OpenAiCompatibleAdapter` (`openai`, `openrouter`, `groq`, `deepseek`, `local_openai`) y `AnthropicAdapter` (`/v1/messages`), integrados en `DynamicAiProvider` desde `container.ts`.
  - *Cero modelos quemados y vigencia dinámica en vivo*: eliminados los modelos y URLs precargados por defecto en `AiProviderSettingsSchema` y `getAiSettings`; `listCompatibleAiModels` ahora sondea en paralelo (`Promise.allSettled`) los candidatos de Gemini para descartar automáticamente modelos retirados/deprecados (`404`, `no longer available`, `retired`) y `testAiConnection` ejecuta inferencia real en todos los proveedores (incluido `/api/chat` en Ollama).
  - *Copiloto IA Operativo (`QueryQualityCopilotUseCase`)*: conectado a `SystemSettingsService` para usar el proveedor/modelo activo del AI Gateway, ampliado `MAX_STEPS` a `8` y corregido el parseo de `function.arguments` (JSON string u objeto) junto con `tool_call_id` en mensajes `role: "tool"`.
- **Copiloto IA Operativo con schema `ia.*` de solo lectura, Tool-Calling y streaming SSE (`0058_quality_copilot.sql`, `0059_copilot_ia_schema.sql`, `copilot-sql-validator.ts`, `copilot-catalog.ts`, `quality-copilot.repository.pg.ts`, `query-quality-copilot.use-case.ts`, `quality.router.ts`, `docs/spec/07_QUALITY_SUPERVISION.md`)**:
  - Creadas tablas `quality_copilot_session` / `quality_copilot_message` (`0058`) y schema `ia` con vistas de solo lectura y rol `copiloto` (`0059`, `READ ONLY`, `statement_timeout = 10s`).
  - Implementado validador SQL (`validateCopilotSql`) que restringe a una única sentencia `SELECT` sobre `ia.*` y catálogo + manual operativo (`copilot-catalog.ts`).
  - Implementado bucle agéntico con herramientas (`consultar_sql`, `leer_conversacion`, `buscar_manual`), freno anti-bucle SQL (máx. 2 reintentos) y streaming SSE en tiempo real (`POST /api/quality/copilot/query/stream`, `GET /api/quality/copilot/sessions`).
- **Revisión humana de pagos en `BILLING_BALANCE`, métricas exactas de cola en dashboards y registro automático de contactos en campañas (`billing-balance.workflow.ts`, `resolve-reply-template.ts`, `case.repository.pg.ts`, `process-campaign-batch.use-case.ts`, `customers.router.ts`, `customer.repository.pg.ts`)**:
  - *Pagos (`billing-balance.workflow.ts`, `resolve-reply-template.ts`)*: `RECORD_PAYMENT` ya no auto-registra ni confirma el pago al cliente; mantiene `payment.status = "PENDING"`, escala a Facturación (`PAYMENT_RECEIPT_PENDING_REVIEW`) e informa que se revisará la información para proceder con el registro.
  - *Dashboards y Telegram (`case.repository.pg.ts`)*: corregidos `dept_escalations`, `all_escalations`, `all_unassigned_convs`, `agent_loads` y `dept_breakdown` para exigir `conv.active_case_id = c.id` y `conv.status = 'open'`, eliminando conteos de escalaciones o casos huérfanos.
  - *Campañas masivas (`process-campaign-batch.use-case.ts`, `container.ts`)*: upsert idempotente de `customer` por `waPhone` y vinculación `linkConversationByPhone` tras envío exitoso, con reintento ante fallos transitorios de BD.
  - *Ordenamiento y filtro WhatsApp en Contactos (`customers.router.ts`, `customer.repository.pg.ts`, `list-customers.use-case.ts`)*: soporte para `sortBy` (`recent`, `name_asc`, `name_desc`, `last_message`) y `hasWhatsapp` (`true`/`false`) en SQL.
- **Enrutamiento contextual limpio, escalamiento a Soporte Técnico ante deuda en `SUPPORT_INTERNET` y `caption` garantizado en campañas (`department-routing.service.ts`, `process-buffered-messages.use-case.ts`, `support-internet.workflow.ts`, `resolve-reply-template.ts`, `process-campaign-batch.use-case.ts`, `docs/spec/02_STATE_MACHINE.md`)**:
  - *Enrutamiento contextual sin contaminación (`DepartmentRoutingService`, `ProcessBufferedMessagesUseCase`)*: ampliado `ROUTING_STOPWORDS` con términos temporales/de seguimiento (`"hace"`, `"horas"`, `"minutos"`, `"dias"`, etc.), filtrado `recentContextText` para considerar únicamente mensajes del cliente (`author === "customer"`) y restringido `preferredDepartmentId`/`preferredWorkflowType` al caso activo actual (`activeAggregate`) sin heredar departamentos de casos cerrados previos (respaldado en `test/departments/department-routing.test.ts`).
  - *Escalamiento en `SUPPORT_INTERNET` con deuda (`support-internet.workflow.ts`, `resolve-reply-template.ts`)*: actualizado `RESPOND_DEBT` para escalar a un asesor de **Soporte Técnico** (`ESCALATED`, motivo `SUPPORT_DEBT_ESCALATED`) informando el saldo pendiente en lugar de auto-cerrar el caso como `COMPLETED` (actualizada `docs/spec/02_STATE_MACHINE.md` y pruebas en `test/cases/engine/support-internet.workflow.test.ts` y `test/ai/compose-debt-amount.test.ts`).
  - *Campañas masivas (`ProcessCampaignBatchUseCase`)*: garantizado `caption: "template:<nombre>"` (con fallback `"template:campaign"`) al registrar el mensaje saliente de campaña para evitar que se atribuya a un agente humano.
- **Correcciones en alertas de SLA, cola sin asignar y comando `/sla` en Telegram (`escalation.repository.pg.ts`, `case.repository.pg.ts`, `telegram-gateway.http.ts`, `docs/API_ENDPOINTS.md`)**:
  - *Cola sin asignar (`EscalationRepositoryPg.findPendingDelayedEscalations`)*: agregados filtros `e.assigned_agent_id IS NULL`, `c.status IN ('ESCALATED', 'HUMAN_ACTIVE')`, `c.assigned_agent_id IS NULL`, `conv.status = 'open'` y exclusión de casos agendados a futuro para evitar alertas en Telegram sobre escalaciones huérfanas de casos ya completados o cerrados (respaldado en `test/escalation/escalation.repository.pg.test.ts`).
  - *Brechas de SLA humano (`CaseRepositoryPg.findUnattendedHumanCases`)*: reemplazada la validación por `unread_count > 0` / `m.case_id` por comparación directa del último mensaje `customer` frente al último mensaje `agent` en la conversación y cálculo de espera desde `COALESCE(last_cust.created_at, conv.last_activity_at)`, evitando falsos positivos tras transferencias internas cuando el asesor ya respondió (respaldado en `test/cases/case.repository.pg.unit.test.ts`).
  - *Sanitización de botones URL (`TelegramGatewayHttp.sendMessage`)*: filtrados botones `inline_keyboard` con URLs locales (`localhost`, `127.0.0.1`, `0.0.0.0`, `::1`) mediante `isPublicTelegramButtonUrl` para evitar que `api.telegram.org` rechace con `400 Bad Request` los envíos de `/sla` cuando no hay `frontendUrl` pública configurada.
- **Métrica de Asistencia y Sesiones de Agentes y Evolución del Score de Calidad (`analytics-sessions.queries.ts`, `get-agent-sessions.use-case.ts`, `analytics.router.ts`, `analytics-excel-stream.builder.ts`, `quality-score-evolution.queries.ts`, `get-quality-score-evolution.use-case.ts`, `quality.router.ts`, `docs/API_ENDPOINTS.md`)**:
  - Agregado `GET /api/analytics/sessions` (`GetAgentSessionsUseCase` + `queryAgentSessions`) para consultar por rango (`from`, `to`), departamento y agente: personas que ingresaron, hora de ingreso/salida, tiempo en el sistema, estado de conexión actual, activación de asignación automática (`AGENT_SHIFT_STARTED` + `autoAssignEnabledNow`) y cierres por inactividad (`inactivity_timeout`), además de la hoja **5. Asistencia y Sesiones** en el exportador Excel (`sections=sessions`).
  - Agregado `GET /api/quality/score-evolution` (`GetQualityScoreEvolutionUseCase` + `queryQualityScoreEvolution`) para consultar la evolución temporal del score de calidad por agente agrupada por `day`, `week` o `month`, junto con el promedio del equipo y la variación (`deltaScore`) frente al período anterior equivalente.
- **Derivación automática a Facturación en `BILLING_BALANCE` cuando hay saldo pendiente, precedencia NLU por falla técnica y fix SQL en conteos (`billing-balance.workflow.ts`, `resolve-reply-template.ts`, `interpret-message.prompt.ts`, `conversation.repository.pg.ts`, `docs/spec/02_STATE_MACHINE.md`)**:
  - Actualizado `RESPOND_DEBT_WITH_OPTIONS` en `BILLING_BALANCE` para escalar a **Facturación** (`ESCALATED`, motivo `BILLING_DEBT_ESCALATED`) en lugar de auto-cerrar el caso cuando el cliente envía su cédula y tiene deuda (`hasDebt = true`), manteniendo el monto pendiente en la respuesta de derivación y actualizando `docs/spec/02_STATE_MACHINE.md` (§15) y las pruebas (`billing-balance.workflow.test.ts`, `resolve-reply-template.test.ts`, `etapa-8-acceptance.test.ts`).
  - Agregada regla y ejemplo en `interpret-message.prompt.ts` (respaldada en `interpret-dispute-and-complaint.test.ts`) para clasificar como `support.internet` cuando el cliente justifica un no pago reportando falla técnica (ej. *"No he pagado porque el internet está malo"*), sin afectar casos puramente de cobranza sin falla técnica.
  - Corregido error `operator does not exist: text = uuid` en `ConversationRepositoryPg.countByStatus` (`/api/conversations/counts`) al filtrar por `userId`, agregando cast explícito `::uuid` y `($1::uuid)::text` en la comparación con `closedByAgentId`.
- **Evitar que solicitudes de baja/cancelación de servicio disparen `billing.balance` (`interpret-message.prompt.ts`)**:
  - Incluida explícitamente la solicitud de baja/cancelación/retiro del servicio o equipos dentro de las exclusiones de `billing.balance`, priorizando `REQUEST_HUMAN` (o el motivo dinámico correspondiente) para derivar a un asesor en lugar de auto-cerrar con consulta de saldo.
- **Endpoint de conteos reales por estado (`conversation.repository.port.ts`, `conversation.repository.pg.ts`, `conversations.router.ts`)**:
  - Agregado `ConversationRepositoryPg.countByStatus` y `GET /api/conversations/counts` para devolver los totales reales (`open`, `pending`, `resolved`, `closed`) mediante `COUNT(*)` agrupado en SQL sin cargar filas.
- **Evitar falsos positivos de `billing.balance` en agradecimientos o cortesías post-cierre (`interpret-message.prompt.ts`)**:
  - Reforzada la regla semántica de `billing.balance` para exigir petición explícita de saldo/factura/fecha límite, evitando que comentarios de cortesía post-cierre que mencionan `"pagar"` o `"pagando"` disparen `CHECK_BALANCE` ni envíen montos pendientes tras un cierre.
- **Evitar herencia de motivos `human_direct` desde historial previo ante saludos puros (`department-routing.service.ts`, `process-buffered-messages.use-case.ts`, `process-buffered-messages.use-case.test.ts`)**:
  - *Problema*: Ante mensajes sin intención clara o saludos puros sin palabras útiles (ej. `"Buenas tardes"`, `"Hola"`), `shouldConsultCatalogByContext` consultaba `resolveBestRoutingForContext` usando el historial previo (`recentContextText`), heredando motivos `human_direct` de conversaciones pasadas (como `"Pago realizado en banco equivocado"`) y derivando de inmediato sin preguntar qué necesitaba el cliente.
  - *Cambio*: Extraído `tokenizeRoutingText` en `DepartmentRoutingService` y restringido `shouldConsultCatalogByContext` en `ProcessBufferedMessagesUseCase` para consultar el catálogo por contexto únicamente si hay un documento adjunto o si el mensaje actual contiene al menos un token útil (`tokenizeRoutingText(text).length > 0`). Agregado test unitario de regresión en `process-buffered-messages.use-case.test.ts`.
- **Actualización de departamento al reclamar casos, circuit breaker anti-bucle `CHECK_BALANCE`, respuestas naturales y corrección de build (`claim-case.use-case.ts`, `process-buffered-messages.use-case.ts`, `interpret-message.prompt.ts`, `expiration.service.ts`, `claim-triage-case.test.ts`, `process-buffered-messages.use-case.test.ts`, `expiration.service.test.ts`)**:
  - *Reclamo entre departamentos (`ClaimCaseUseCase`)*: cuando un agente que no pertenece al departamento actual del caso lo reclama (o el caso está en `General`/triage), adopta el `primaryDepartmentId` del agente, registra el evento `CASE_DEPARTMENT_CHANGED`, emite `previousDepartmentId`/`previousDepartmentName` por SSE y deja un mensaje de sistema indicando el cambio de área.
  - *Precedencia NLU y anti-bucle `CHECK_BALANCE`*: restringida la clasificación `billing.balance` en `interpret-message.prompt.ts` únicamente a consultas explícitas de saldo/factura/fecha límite (excluyendo reportes de falta de internet, retiro de equipos o quejas). Agregado circuit breaker en `ProcessBufferedMessagesUseCase` que, ante un `CHECK_BALANCE` repetido en `< 30 min` tras una respuesta de `ai` sobre saldo pendiente, escala a humano (`CHECK_BALANCE_LOOP_BREAKER`) y desactiva la automatización en lugar de auto-cerrar el caso.
  - *Mensajería natural y sin textos internos*: reemplazado el motivo crudo de enrutamiento por contexto por `"Derivación automática según consulta del cliente"` y naturalizada la solicitud de comprobante (`WAITING_USER_RECEIPT`) mediante `composeReply.execute`.
  - *Protección de expiración y tipos de producción*: excluidos de expiración por inactividad los casos en `HUMAN_ACTIVE` o con `schedulingMetadata.scheduledAt` (`ExpirationService` y `ProcessBufferedMessagesUseCase`), y corregidos errores de compilación `tsc -p tsconfig.build.json` (`CaseStatus`, `composeReply.execute`, `priorChronological` y `author === "ai"`).
- **Evitar herencia de departamento por `[unsupported]` suelto en conversaciones cerradas (`process-buffered-messages.use-case.ts`, `process-buffered-messages.use-case.test.ts`)**:
  - *Problema*: Cuando una conversación ya `resolved`/`closed` recibía un mensaje `type: "unsupported"` sin texto útil antes del mensaje real del cliente, `handleUnsupportedMediaEscalation` consultaba `resolveBestRoutingForContext` sobre los mensajes históricos del caso cerrado anterior, creando un nuevo caso `ESCALATED` en el área equivocada y silenciando el bot antes de procesar la nueva consulta.
  - *Cambio*: Si `isConvClosedOrResolved && !activeAggregate && !isSpecificIntent`, no se hereda el área de mensajes cerrados ni se escala; se solicita contexto brevemente al cliente manteniendo la automatización activa para el mensaje siguiente.
- **Trazabilidad en chat y auditoría cuando un caso queda en cola pendiente sin auto-asignación (`escalation.service.ts`, `auto-assign-agent.service.ts`, `audit-humanizer.service.ts`, `derive-conversation.use-case.ts`, `auto-assign-on-escalate.test.ts`, `docs/spec/03_API_CONTRACT.md`)**:
  - *Problema*: Cuando un caso escalaba a un departamento sin asesores elegibles para auto-asignación, no se insertaba ningún mensaje `system` en la conversación (dejando un salto visual entre la respuesta de IA y el posterior reclamo manual) ni se guardaba en `audit_event` qué asesores fueron evaluados ni por qué fueron descartados.
  - *Cambio*:
    - `EscalationService` registra ahora un mensaje `author: "system"` (`📥 Caso derivado a la cola del área <Departamento> (pendiente de asignación). Motivo: ...` o envío al pool de triage) y emite `MESSAGE_SENT` cuando el caso queda en cola pendiente (suprimido en `DeriveConversationUseCase` mediante `suppressQueueSystemMessage: true` para no duplicar el mensaje de derivación manual).
    - `AutoAssignAgentService.diagnoseDepartmentAvailability` evalúa cada asesor del departamento e informa el motivo exacto de exclusión (`inactive`, `role_excluded`, `shift_off`, `status_paused`, `status_offline`, `sse_disconnected`, `capacity_full`).
    - `EscalationService.tryAutoAssign` persiste el evento `CASE_AUTO_ASSIGN_SKIPPED` en `audit_event` cuando no hay agente elegible, y `AuditHumanizerService` lo formatea en **Auditoría & Logs** con el detalle por asesor.
- **Reapertura y derivación manual tolerante a casos huérfanos históricos (`derive-conversation.use-case.ts`, `container.ts`, `derive-conversation.use-case.test.ts`, `docs/API_ENDPOINTS.md`)**:
  - *Causa raíz*: Al pulsar *"Reabrir y derivar a un área"* (`POST /api/conversations/:id/derive`) en una conversación `resolved`/`closed` sin `activeCaseId`, `DeriveConversationUseCase` buscaba cualquier caso no terminal en la tabla `"case"` y bloqueaba al asesor con `"Esta conversación ya tiene un caso. Transfiérelo desde el caso."` cuando existía un caso huérfano histórico (`PAUSED`/`WAITING_USER`/`NEW`/etc.) que la UI no mostraba como activo.
  - *Cambio*: En conversaciones `resolved`/`closed`, se evalúa el caso activo con `resolveConversationCases` (solo bloquea si `activeCaseId` apunta a un caso vivo explícito); si existen casos huérfanos no terminales previos, se cancelan automáticamente mediante `cancelSiblingNonTerminalCases` (resolviendo también sus escalaciones obsoletas) antes de crear el nuevo caso en el departamento destino, y se actualiza `last_activity_at` para mostrar la conversación reabierta al tope de `Abiertas`.
- **Bloqueo estricto de auto-asignación y drenaje sobre departamentos revocados (`0057_prune_stale_agent_active_departments.sql`, `agent-department-scope.helper.ts`, `update-agent.use-case.ts`, `deactivate-agent.use-case.ts`, `update-agent-availability.use-case.ts`, `auto-assign-agent.service.ts`, `drain-department-queue.service.ts`, `escalated-queue-overflow.service.ts`, `realtime.router.ts`)**:
  - *Causa raíz*: Al revocar un departamento de un agente en `PUT /api/agents/:id` (`UpdateAgentUseCase`), la columna `agent.active_department_ids` conservaba el UUID del departamento anterior. Como `AutoAssignAgentService`, `DrainDepartmentQueueService`, `EscalatedQueueOverflowService` y `realtime.router.ts` evaluaban `activeDepartmentIds` con cortocircuito sin verificar la pertenencia vigente (`primaryDepartmentId` / `agent_membership`), el motor seguía derivando casos de ese departamento revocado al agente.
  - *Mitigación*:
    - Creado `agent-department-scope.helper.ts` (`isAgentEligibleForDepartmentQueue`, `pruneActiveDepartmentIds`, `resolveAgentQueueDepartmentIds`) para exigir pertenencia real al departamento como invariante antes de aceptar cualquier cola en `activeDepartmentIds`.
    - Actualizado `UpdateAgentUseCase` para depurar `activeDepartmentIds` cada vez que cambian `primaryDepartmentId` o `departmentIds` (y apagar `autoAssignEnabled`/`availabilityStatus` al desactivar vía `active: false` o `DeactivateAgentUseCase`).
    - Actualizado `UpdateAgentAvailabilityUseCase` para sanear IDs huérfanos de `activeDepartmentIds` en cualquier actualización de disponibilidad o presencia.
    - Actualizados `AutoAssignAgentService`, `DrainDepartmentQueueService`, `EscalatedQueueOverflowService` y `realtime.router.ts` para validar membresía vigente en lugar de confiar en `activeDepartmentIds` aislados.
    - Agregada migración `0057_prune_stale_agent_active_departments.sql` para limpiar UUIDs huérfanos en registros existentes de PostgreSQL y tests unitarios de regresión en los 5 suites afectados.
    - Actualizada versión de backend a `0.2.20` (`package.json`) y documentación en `docs/API_ENDPOINTS.md`.
- **Corrección de paginación/filtrado por agente y departamento, visibilidad de `En espera` y búsqueda normalizada de teléfonos (`conversation.repository.port.ts`, `conversation.repository.pg.ts`, `list-conversations.use-case.ts`, `search-conversations.use-case.ts`, `conversations.router.ts`, `complete-case.use-case.ts`, `schedule-case.use-case.ts`, `list-conversations.use-case.test.ts`, `fakes.ts`)**:
  - Pre-filtrado en SQL por `departmentId` y `userId` (`assigned_agent_id` o `closedByAgentId`) y aplicación de `limit`/`offset` únicamente **después** de evaluar `resolveConversationCases`, evitando que conversaciones asignadas a un agente o de un área desaparezcan al quedar fuera de los primeros `N` chats globales.
  - Priorización de conversaciones activas (`open` y `pending`) por encima de `resolved`/`closed` cuando no se envía `status`, y ampliación del límite máximo de `GET /api/conversations` a `500`.
  - Normalización de dígitos en `ConversationRepositoryPg.search` (`regexp_replace`) para que teléfonos con formato (`+593 998 296 600` o `0998296600`) encuentren coincidencias en PostgreSQL, junto con ampliación del pool de candidatos antes de filtrar por agente/área.
  - Actualización de `last_activity_at` al completar (`CompleteCaseUseCase`), poner en espera (`ScheduleCaseUseCase`, asegurando también `active_case_id`) o cerrar (`POST /api/conversations/:id/close`) un caso/conversación para mantenerlo inmediatamente visible en su pestaña destino.
  - Agregados tests de regresión en `list-conversations.use-case.test.ts` (agente fuera del top 40 global y conversación `pending` frente a `resolved` recientes).
- **Endurecimiento de transferencias, claim, asignación atómica y arbitraje IA (`transfer-case.use-case.ts`, `claim-case.use-case.ts`, `assign-case.use-case.ts`, `case-handoff.helper.ts`, `escalation.service.ts`, `case-arbitration.service.ts`, `case.repository.pg.ts`, `realtime-broadcaster.ts`, `reply-as-human.use-case.ts`)**:
  - Reapertura automática de conversaciones `resolved`/`closed`, limpieza de `schedulingMetadata` y cancelación con reintento de casos hermanos al transferir, reclamar o reasignar, evitando bloqueos `"No puedes actuar sobre un caso asignado a otro agente"`.
  - Asignación atómica `claimUnassignedAgent` con optimistic locking para eliminar carreras entre `ClaimCase`, `DrainDepartmentQueueService`, `EscalatedQueueOverflowService` y `tryAutoAssign`.
  - `EscalationService` conserva `active_case_id` en cola y reabre escalaciones previas; `CaseArbitrationService` reutiliza casos `HUMAN_ACTIVE`/`ESCALATED` en `REQUEST_HUMAN`/`human_direct`; `HUMAN_ASSIGNED` incluye `previousAgentUserId`.
- **Clasificación contextual de audio/imagen, normalización MIME y saludos puros (`process-buffered-messages.use-case.ts`, `gemini-adapter.ts`, `interpret-message.prompt.ts`)**:
  - Eliminado el sesgo que forzaba `isReceipt = true` en `replyTo` o en lotes con audio/contexto técnico tras una foto de router; preservada la referencia de audio si falla la transcripción y normalizado `mimeType` (`audio/ogg; codecs=opus` → `audio/ogg`) en `GeminiAdapter`.
  - Regla normativa en `interpret-message.prompt.ts` para clasificar saludos puros sin motivo como `UNCLEAR` y pedir contexto antes de derivar.
- **Permisos de Configuración por Departamento, Auditoría de Red, Contactos y Paginación (`settings.router.ts`, `system-settings.service.ts`, `system-settings.entity.ts`, `container.ts`, `parse-whatsapp-webhook.ts`, `conversation.repository.pg.ts`, `list-conversations.use-case.ts`, `conversations.router.ts`)**:
  - Política `settings.access_policy` (`GET /api/settings/access-policy`, `PUT /api/admin/settings/access-policy`) para autorizar pestañas de configuración por departamento y acceso de agentes de Soporte a Routers/OLTs con auditoría completa en `audit_event`.
  - Soporte para contactos compartidos (`type: "contact"`) en `parse-whatsapp-webhook.ts` y paginación `limit`/`offset` en `GET /api/conversations`.
- **Cédula compartida entre múltiples números de teléfono (`0056_allow_shared_customer_national_id.sql`, `create-customer.use-case.ts`, `update-customer.use-case.ts`, `customer.repository.pg.ts`)**:
  - Eliminada la restricción `UNIQUE` sobre `customer.national_id` en PostgreSQL (manteniendo índice no único `idx_customer_national_id`) y la validación que bloqueaba registrar o actualizar otro número de teléfono con la misma cédula, permitiendo gestión manual por parte de los asesores (p. ej. familiares o terceros del titular).
  - Actualizado `CustomerRepositoryPg.upsertByNationalId` para resolver por `wa_phone` o `national_id` sin depender de `ON CONFLICT (national_id)`.
- **Cálculo preciso de SLA con timestamps reales, protección contra expiración prematura tras mensajes salientes/PDF y enrutamiento semántico por catálogo dinámico (`message.repository.port.ts`, `message.repository.pg.ts`, `list-conversations.use-case.ts`, `search-conversations.use-case.ts`, `conversations.router.ts`, `department-routing.service.ts`, `department-resolver.service.ts`, `process-buffered-messages.use-case.ts`, `reply-as-human.use-case.ts`)**:
  - Expuestos `lastCustomerMessageAt` y `lastAgentMessageAt` por conversación (incluyendo respuestas de asesores y campañas masivas con `author = 'agent'`) para evitar falsos positivos de SLA cuando un evento `system` (como una transferencia) queda como último mensaje de la vista previa.
  - Evitado el cierre automático por inactividad (`EXPIRED`) cuando hubo actividad saliente de agente/campaña/plantilla en las últimas 24h o ingreso de documentos/PDF, refrescando además `expiresAt` al responder un asesor humano.
  - Incorporado `DepartmentRoutingService.resolveBestRoutingForContext` para analizar el mensaje actual, documentos adjuntos/previos y contexto reciente contra todos los motivos activos del catálogo por departamento antes de caer en fallbacks rígidos por prefijo.
- **Toma de direcciones sin listas fijas de ciudades ni loops de GPS y respeto de disponibilidad en desborde de colas (`sales.workflow.ts`, `home-relocation.workflow.ts`, `escalated-queue-overflow.service.ts`)**:
  - Eliminada la restricción rígida de ciudades/palabras clave en `sales.workflow.ts` y `home-relocation.workflow.ts`, reemplazando el reseteo infinito de intentos en `WAITING_USER_LOCATION` por escalamiento controlado a asesor cuando el texto no resuelve cobertura automática.
  - Corregidos `hasConnectedEligibleAgent` y `pickConnectedManager` en `EscalatedQueueOverflowService` para filtrar asesores/supervisores con `availabilityStatus` en `"paused"` u `"offline"`, respetar jerarquía de gerentes (prioridad 1: mismo departamento; prioridad 2: `fallbackDepartmentId` configurado; prioridad 3: supervisor global sin área) y evitar asignaciones cruzadas a áreas no relacionadas, manteniendo el caso en la cola (`ESCALATED`) cuando no hay personal operativo disponible.
- **Entrega inmediata de transferencias, SSE multi-departamento y filtro de contratos vigentes (`transfer-case.use-case.ts`, `realtime.router.ts`, `container.ts`, `customer.repository.pg.ts`)**:
  - Actualizado `TransferCaseUseCase` para refrescar `conversation.last_activity_at` al transferir un caso, ubicándolo al tope de la bandeja del receptor.
  - Extendido `/api/realtime` (`realtime.router.ts`) para suscribir a todos los departamentos y membresías del agente (`primaryDepartmentId`, `departmentIds`, `activeDepartmentIds`, `listMembershipDepartmentIds`) en lugar de solo su área primaria.
  - Filtrados `getContracts` y `batchGetContracts` en `CustomerRepositoryPg` para retornar únicamente contratos en estado `Activo`, `Cortado` o `Cortesía` (excluyendo rechazados, anulados o retirados).
- **Endurecimiento de producción para NLU, comprobantes visuales, rescate IA y reapertura manual de chats (`interpret-message.prompt.ts`, `intent-catalog.ts`, `docs/spec/06_AI_PROMPTS.md`, `advance-case.use-case.ts`, `process-buffered-messages.use-case.ts`, `escalation.service.ts`, `ai-waiting-rescue.service.ts`, `conversation.repository.port.ts`, `conversation.repository.pg.ts`, `derive-conversation.use-case.ts`, `gemini-adapter.ts`, `interpret-message.use-case.ts`, `audit-humanizer.service.ts`)**:
  - **Precedencia NLU para disputas, quejas, bajas de TV y avisos de transferencia (`interpret-message.prompt.ts`, `intent-catalog.ts`, `06_AI_PROMPTS.md`)**:
    - *Por qué*: Reclamos tras avisos de cobranza (*"me cortaron y no consumí todo el mes, ya no quiero el servicio"*), preguntas sobre dar de baja servicios adicionales (*"cancelar el servicio de televisión"*, por el doble sentido de *"cancelar"* en Ecuador) y avisos inminentes de transferencia (*"Ya le envío la transferencia"*) se clasificaban erróneamente como `billing.balance` o `UNCLEAR`, consultando saldo o pidiendo aclaración en vez de atender el caso real.
    - *Cambio*: Se reforzó la precedencia de `billing.dispute` y `general.complaint` sobre `billing.balance`, se incorporó el intent canónico `billing.plan_change` (`workflowType: null`, deriva directo a `REQUEST_HUMAN` en **Facturación** sin consultar saldo) con desambiguación explícita de *"cancelar servicio/TV/plan"* vs *"cancelar factura/pago"*, y se añadieron reglas + ejemplos *few-shot* para avisos de envío inminente de comprobante (`billing.record_payment`).
  - **Cierre automático de conversación al completar casos por IA (`advance-case.use-case.ts`)**:
    - *Por qué*: Al finalizar un flujo automático (`outcome.type === "COMPLETED"`, p. ej. `BILLING_BALANCE` en `RESPOND_DEBT_WITH_OPTIONS`), se limpiaba `active_case_id = null` pero `conversation.status` permanecía en `"open"`, dejando chats en estado limbo (`ABIERTA` + `IA` + `Sin caso activo`) fuera de colas y fuera de rescate.
    - *Cambio*: Al completar un caso por IA y comprobar que no existe otro caso vivo en la misma conversación, se marca la conversación como `"resolved"` y se reinicia `unreadCount` a `0` (reabriéndose automáticamente si el cliente vuelve a escribir una nueva consulta).
  - **Bloqueo de falsas confirmaciones en `CLOSING_ACKNOWLEDGMENT` y derivación obligatoria a Facturación para comprobantes visuales (`process-buffered-messages.use-case.ts`)**:
    - *Por qué*: En conversaciones previamente marcadas como `RESUELTA` con historial de confirmación de pago del mes anterior, al llegar un comprobante nuevo del mes siguiente el LLM podía emitir flags de cierre/cortesía (`isClosing`/`isThankYou`) que entraban al bloque `CLOSING_ACKNOWLEDGMENT`, respondiendo falsamente *"Tu pago ha sido registrado correctamente"* sin reabrir el chat ni crear caso. Además, por política operativa, todo comprobante visual (foto/documento) debe pasar siempre por validación humana en Facturación.
    - *Cambio*: Se limpian `isClosing`/`isThankYou`/`isCourtesy`/`serviceConfirmed` cuando `visualReceipt === true`, se bloquea `CLOSING_ACKNOWLEDGMENT` ante cualquier comprobante visual, media real (`hasValidMediaInBatch`) o reporte de falla, y se centralizó `escalateVisualPaymentReceipt` para que todo comprobante visual (en caso nuevo o activo) reabra la conversación, guarde cédula/monto/referencia en el contexto (`status: "PENDING"`) y escale siempre a **Facturación** sin ejecutar `RECORD_PAYMENT` automático.
  - **Escalamiento inmediato ante errores técnicos del proveedor IA sin disfrazarlos como `IA no entendió` (`gemini-adapter.ts`, `interpret-message.use-case.ts`, `process-buffered-messages.use-case.ts`)**:
    - *Por qué*: Ante fallos del proveedor de IA (como `Gemini HTTP 402` por créditos prepago agotados), el adaptador reintentaba en vano y degradaba silenciosamente a `UNCLEAR`, respondiendo *"No logré comprender del todo tu solicitud"* incluso ante fotos nítidas de comprobantes y acumulando chats en `GENERAL` como `IA no entendió`.
    - *Cambio*: Errores HTTP `401`/`402`/`403` en Gemini se marcan `retryable: false`; `InterpretMessageUseCase` propaga `{ _aiError: true, _aiErrorType, _aiErrorMessage }` y `ProcessBufferedMessagesUseCase` escala de inmediato en el primer fallo con `reason: "AI_ERROR"` (o `"TIMEOUT"`) y prioridad `high`, sin enviar `CLARIFY`.
  - **Fin al bucle infinito de `AI_STUCK_TIMEOUT` y rescate de conversaciones huérfanas tras `CLARIFY` (`escalation.service.ts`, `ai-waiting-rescue.service.ts`, `conversation.repository.port.ts`, `conversation.repository.pg.ts`, `audit-humanizer.service.ts`)**:
    - *Por qué*: (1) Si un caso previamente escalado era devuelto a la IA (`ReactivateAutomationUseCase`), su fila previa en `escalation` hacía que `escalateExistingCase` retornara sin cambiar el estado a `ESCALATED` ni apagar la automatización, disparando mensajes de sistema cada 2 minutos en bucle infinito; (2) Las conversaciones que recibían un `CLARIFY` sin caso activo quedaban en `ABIERTA` + `Sin caso activo` indefinidamente si el cliente no volvía a escribir.
    - *Cambio*: `escalateExistingCase` y `ensureEscalationRecord` ahora re-escalan de verdad casos reactivados (`ESCALATED`, `automation.enabled = false`, fila `escalation` reabierta a `PENDING` + `tryAutoAssign`), y `AiWaitingRescueService` valida que el caso haya salido de IA antes de registrar notas; además se incorporó `listStaleOpenWithoutCase` + rescate `AI_CLARIFY_TIMEOUT` (ventana 48 h) con inferencia contextual de área (`Facturación` / `Soporte Técnico` / `General`).
  - **Reapertura y derivación manual de conversaciones resueltas o cerradas (`derive-conversation.use-case.ts`)**:
    - *Por qué*: Cuando una conversación quedaba en `Resueltas` o `Cerradas` pero requería nueva atención humana (ej. comprobantes enviados sobre un chat cerrado), los asesores y administradores no podían reabrirla y derivarla al departamento correspondiente.
    - *Cambio*: `DeriveConversationUseCase` (`POST /api/conversations/:id/derive`) ahora permite reabrir conversaciones `resolved`/`closed` (sin caso abierto activo), cambia su estado a `"open"`, infiere `workflowType` según el departamento destino, crea y deriva el caso nuevo (con auto-asignación si hay asesores disponibles), registra nota interna de reapertura y retorna `reopened: true`.
  - **Cobertura de pruebas**: Agregados/ampliados tests en `interpret-dispute-and-complaint.test.ts`, `advance-case.use-case.test.ts`, `ai-waiting-rescue.service.test.ts`, `etapa-5-acceptance.test.ts`, `case-arbitration.service.test.ts`, `process-buffered-messages.use-case.test.ts` y `derive-conversation.use-case.test.ts`.
- **Ciclo de vida real de sesiones, presencia desacoplada de auto-asignación, cierre al cerrar pestaña y timeout configurable por inactividad (`0055_agent_sessions_and_presence.sql`, `agent-session.entity.ts`, `agent-session.repository.pg.ts`, `session-lifecycle.service.ts`, `session.middleware.ts`, `cookies.ts`, `auth.router.ts`, `realtime.router.ts`, `update-agent-availability.use-case.ts`, `auto-assign-agent.service.ts`, `drain-department-queue.service.ts`, `system-settings.entity.ts`, `system-settings.service.ts`, `settings.router.ts`, `list-agent-sessions.use-case.ts`, `audit.router.ts`, `audit-humanizer.service.ts`, `container.ts`)**:
  - Agregada tabla `agent_session` (ingreso, última actividad real, salida, motivo de cierre `manual` / `tab_closed` / `inactivity_timeout` / `superseded` / `forced`, duración conectada, IP y user-agent) y columna `agent.availability_status` (`available` / `paused` / `offline`).
  - Separada la **presencia/disponibilidad** (`availabilityStatus`) de la **asignación automática** (`autoAssignEnabled`): un agente puede estar `available` sin recibir reparto automático, mientras que pasar a `paused` u `offline` apaga automáticamente `autoAssignEnabled` y detiene asignaciones nuevas. Además, cada inicio de sesión explícito (`openSession`) garantiza `autoAssignEnabled: false` para impedir asignaciones sorpresa apenas el agente se loguea (sin afectar recargas `F5`).
  - Convertida la cookie `sid` a cookie de sesión (sin `maxAge` persistente) y añadida ventana de gracia configurable (`tabCloseGraceSeconds`, default 25 s) sobre el canal SSE para cerrar la sesión (`tab_closed`) al cerrar la pestaña sin romper recargas rápidas (`F5`).
  - Implementado control real de inactividad (`inactivityTimeoutMinutes`, default 120 min, configurable vía `GET/PUT /api/admin/settings/session` y `GET /api/settings/session-policy`), ignorando polling de fondo marcado con `x-background-poll: 1`, añadiendo `POST /api/auth/heartbeat` y un watcher periódico que revoca sesiones vencidas, apaga disponibilidad/auto-asignación y audita `AGENT_SESSION_EXPIRED_INACTIVITY`.
  - Expuesto `GET /api/audit/sessions` con filtros, paginación por cursor, alcance departamental y métricas agregadas (`activeCount`, `closedCount`, `inactivityExpiredCount`, `avgDurationSeconds`).
- **Trazabilidad total en chat (`author: "system"`) y Auditoría (`audit_event`) para todos los movimientos humanos y de IA (`escalation.service.ts`, `drain-department-queue.service.ts`, `escalated-queue-overflow.service.ts`, `claim-case.use-case.ts`, `assign-case.use-case.ts`, `schedule-case.use-case.ts`, `disable-automation.use-case.ts`, `cancel-case.use-case.ts`, `expiration.service.ts`, `advance-case.use-case.ts`, `conversations.router.ts`, `audit-humanizer.service.ts`, `container.ts`)**:
  - Agregadas notas de sistema visibles en la conversación para asignaciones automáticas iniciales, asignaciones automáticas desde cola, reclamo manual de casos, reasignación entre agentes (indicando agente origen y destino), puesta en espera/agendamiento, devolución al asistente IA, cancelación, expiración por inactividad, cierre de conversación y resolución automática por IA.
  - Garantizado el registro en `audit_event` (con `actorType: "system"` / `"agent"`, `departmentId` raíz y motivos legibles) para todas las acciones faltantes (`CASE_COMPLETED_BY_AI`, `CASE_EXPIRED`, `CASE_CANCELLED`, `CONVERSATION_CLOSED`, `CASE_SCHEDULED`, `CASE_QUEUE_OVERFLOW`, `CASE_AUTO_ASSIGNED`, `CASE_CLAIMED`, `AUTOMATION_ENABLED`/`DISABLED`) y sus resúmenes narrativos en `audit-humanizer.service.ts`.
- **Mitigación integral de liberación de cupos, drenaje de colas y auditoría de conteos activos (`case.repository.pg.ts`, `escalation.repository.pg.ts`, `department.repository.pg.ts`, `analytics-detail.queries.ts`, `drain-department-queue.service.ts`, `assign-case.use-case.ts`, `complete-case.use-case.ts`, `schedule-case.use-case.ts`, `cancel-case.use-case.ts`, `transfer-case.use-case.ts`, `disable-automation.use-case.ts`, `ai-waiting-rescue.service.ts`, `container.ts`)**:
  - Corregidos `countActiveCasesByAgent`, `DepartmentRepositoryPg.countActiveCasesByDepartment` y la consulta `live_agg` de saturación en `analytics-detail.queries.ts` para exigir `conversation.status = 'open'` y `schedulingMetadata.scheduledAt IS NULL`, eliminando cupos fantasma y sobreconteos de ocupación por chats cerrados, resueltos o en espera.
  - Reforzado `findNextPendingForDepartment` y `findPendingOlderThan` para ignorar escalaciones asociadas a conversaciones cerradas/resueltas/en espera o casos ya asignados.
  - Serializado `DrainDepartmentQueueService.drainQueueForDepartment` por departamento (evitando condiciones de carrera ante liberaciones simultáneas) y agregados `drainAfterSlotReleased` (drenaje multi-cola del agente que liberó el cupo) y `drainAllActiveDepartments` (barrido periódico de seguridad en `AiWaitingRescueService`).
  - Conectado el drenaje reactivo en todos los flujos que liberan cupos: completar caso, poner en espera, cancelar caso, transferir caso a otra área/agente (creando además fila `escalation` `PENDING` cuando el área destino no tiene cupos), reasignar caso a otro agente (`AssignCaseUseCase`, propagando además `departmentId` en auditoría) y devolver el caso al asistente IA.
- **Tiempo máximo de espera con IA configurable por departamento (`0054_department_ai_waiting_rescue_minutes.sql`, `department.entity.ts`, `department.repository.pg.ts`, `create-department.use-case.ts`, `update-department.use-case.ts`, `admin/departments.router.ts`, `ai-waiting-rescue.service.ts`, `system-settings.service.ts`)**:
  - Agregada la columna `ai_waiting_rescue_minutes` (nullable, rango `1..1440`) en `department` para ajustar dinámicamente el umbral de derivación automática desde IA por cada área, y reducido el umbral por defecto del sistema de `45 min` a `15 min`.
  - Actualizado `AiWaitingRescueService` para consultar el mínimo umbral efectivo entre departamentos activos, evaluar cada caso contra el límite de su propio departamento antes de escalarlo, reflejar el límite aplicado en la nota del chat y registrar el evento `CASE_AI_TIMEOUT_RESCUED` en `audit_event` con contexto completo.
- **Auditoría empresarial legible con resolución automática de entidades y resumen de cambios (`audit-humanizer.service.ts`, `audit-context.query.ts`, `audit.repository.pg.ts`, `list-audit-events.use-case.ts`, `audit.dto.ts`, `transfer-case.use-case.ts`)**:
  - Enriquecido `GET /api/audit` con resolución en lote (sin N+1) de agentes, departamentos, casos y clientes referenciados por UUID tanto en eventos nuevos como históricos.
  - Expuestos `summary` (explicación en español de qué ocurrió, por qué y qué campos cambiaron en `beforeState`/`afterState`, p. ej. `Espera máxima con IA (2h 30m → 15 min)`), `resourceLabel` (identificación humana del recurso) y `details` (pares etiqueta/valor legible conservando `technicalId`), además de propagar `departmentId` en los eventos `CASE_TRANSFERRED` y `CASE_ASSIGNED` de `TransferCaseUseCase`.
- **Monitor de archivos en Google Drive (`CONTRATOS` / `CARTERA`), alertas en Telegram y cooldown persistente en Redis (`drive-file-sync.entity.ts`, `report-drive-file-sync.use-case.ts`, `drive-sync-integration.router.ts`, `system-settings-drive-file-sync.store.ts`, `check-system-alerts.use-case.ts`, `send-telegram-digest.use-case.ts`, `send-telegram-alert.use-case.ts`, `alert-cooldown-cache.service.ts`, `settings.router.ts`, `n8n/monitor-drive-files.json`)**:
  - Agregado esquema `driveMonitor` configurable en `TelegramSettings` (`enabled`, `staleThresholdHours` global de 1 a 720 h y override por archivo, `notifyOnModification`, `notifyOnStale`) junto con el store `SystemSettingsDriveFileSyncStore` persistido en `system_setting` (`key: "drive.file_sync"`).
  - Creado el endpoint interno `POST /api/integrations/drive-files/report` (autenticado con `X-Internal-Api-Key` vía `timingSafeEqual`) consumido por el workflow `n8n/monitor-drive-files.json` cada 5 minutos. Registra el baseline inicial en la primera captura y, cada vez que cambia `modifiedTime`, envía una alerta inmediata a Telegram con fecha/hora local, editor (`lastModifyingUser.displayName` / email) y enlace a Drive.
  - Extendido `CheckSystemAlertsUseCase` y `SendTelegramDigestUseCase` para evaluar frescura de `CONTRATOS` y `CARTERA` contra el temporizador en horas configurado y mostrar duraciones legibles en días, horas y minutos (`formatDurationMinutes`) para SLA, cola de espera y Drive.
  - Agregado `GET /api/admin/settings/telegram/drive-files` y soporte de simulación `DRIVE_SYNC` en `POST /api/admin/settings/telegram/test-alert`.
  - Respaldado `AlertCooldownCacheService` con Redis (`SET ... PX ... NX`) en `container.ts` para evitar reenvíos de alertas tras reinicios del backend, y filtrados botones `inline_keyboard` con URLs locales (`localhost`/`127.0.0.1`) en `SendTelegramAlertUseCase`.
- **Búsqueda normalizada de teléfonos y conversaciones vinculadas en Contactos (`customer.repository.pg.ts`, `customer-search.helper.ts`)**:
  - Se normalizan los dígitos de búsqueda en `GET /api/customers` (`+593...`, `5939...`, `09...`) sin alterar la parametrización SQL.
  - Se extiende el filtro de búsqueda hacia las conversaciones vinculadas al contacto (`conversation.customer_id = c.id` por `wa_phone` y `wa_profile_name`), permitiendo ubicar al cliente aunque su conversación haya iniciado desde un número secundario de WhatsApp.
- **Enriquecimiento y deduplicación de eventos `HUMAN_ASSIGNED` en tiempo real (`cases.router.ts`, `escalation.service.ts`, `drain-department-queue.service.ts`, `escalated-queue-overflow.service.ts`, `take-control.use-case.ts`, `transfer-case.use-case.ts`)**:
  - Se eliminaron las emisiones duplicadas de `HUMAN_ASSIGNED` sin datos de cliente en `/api/cases/:id/claim`, `/assign` y `/reassign`.
  - Se enriquecieron todos los publicadores de `HUMAN_ASSIGNED` (`tryAutoAssign`, `DrainDepartmentQueueService`, `EscalatedQueueOverflowService`, `TakeControlUseCase` y `TransferCaseUseCase`) con `conversationId`, `customerName` y `customerPhone` para evitar notificaciones vacías en la campana.
- **Diferenciación y escalación contextual de mensajes `unsupported` de WhatsApp (`unsupported-message.ts`, `parse-zernio-webhook.ts`, `parse-whatsapp-webhook.ts`, `zernio-history-sync.worker.ts`, `interpret-message.prompt.ts`, `process-buffered-messages.use-case.ts`, `escalation.service.ts`, `business-reply-catalog.ts`)**:
  - Se normalizan los eventos `unsupported` de Meta Cloud API / Zernio (p. ej. códigos `131051`, `131052`, `131060` o `text: "[Unsupported message]"` sin adjuntos) con `type: "unsupported"`, `body: "[unsupported]"` y detalle saneado en `caption`, evitando que se mezclen como texto del cliente o disparen cierres erróneos.
  - Se descarta el stub `[unsupported]` cuando en el mismo lote llegan adjuntos multimedia válidos.
  - Ante un elemento no legible por API (`unsupported`), el procesador lee el contexto reciente de la conversación (hasta 15 mensajes) e interpreta mediante NLU si corresponde derivar al área inferida o escalar por defecto al departamento `General`, enviando al cliente una confirmación amable (`MEDIA_UNAVAILABLE`) sin pedirle reenvío ni mencionar detalles técnicos internos.
- **Módulo de Analíticas Gerenciales, Trazabilidad Multi-Agente y Exportación Streaming a Excel (`analytics.repository.pg.ts`, `analytics-detail.queries.ts`, `analytics.router.ts`, `analytics-excel-stream.builder.ts`, `analytics-labels.ts`, `migrations/0052_analytics_performance_indexes.sql`)**:
  - Agregada atribución en tres planos para asesores (`casesTouched`, `casesResolved`, `casesTransferred`, `uniqueCustomersCount`, `lastCaseAt`), corrección de `fromAgentId` en eventos `CASE_TRANSFERRED` (`transfer-case.use-case.ts`) y filtrado de usuarios sin actividad ajena en reportes por área.
  - Nuevos endpoints paginados y exportables: `GET /api/analytics/departments-summary`, `GET /api/analytics/cases`, `GET /api/analytics/customers`, `GET /api/analytics/export/estimate` y `GET /api/analytics/export/excel` (streaming real con `exceljs@4.4.0` en 4 hojas con etiquetas en español de negocio y fechas 24h `America/Guayaquil`).
  - Agregada migración `0052_analytics_performance_indexes.sql` con índices para consultas de rendimiento por departamento, agente y fecha.
- **Mitigación de Desborde en Cola de Escalaciones y Rescate IA (`escalated-queue-overflow.service.ts`, `ai-waiting-rescue.service.ts`, `department.entity.ts`, `system-settings.entity.ts`, `migrations/0051_case_stale_ai_rescue_index.sql`, `migrations/0053_department_fallback_overflow.sql`)**:
  - Agregado campo opcional `fallback_department_id` por departamento (migración `0053`, puertos, repositorios Postgres, routers admin y `create/update-department.use-case.ts`) más parámetro global `queueOverflowMinutes` (default `15`) en `SystemSettingsService`.
  - Implementado `EscalatedQueueOverflowService` conectado al ciclo periódico de `AiWaitingRescueService` para derivar automáticamente casos escalados sin asesor hacia su departamento de respaldo (auto-asignando si hay agente disponible o dejándolo en cola del área de respaldo) y auditar/notificar en tiempo real.
  - Agregada migración `0051_case_stale_ai_rescue_index.sql` para acelerar la detección de casos estancados esperando respuesta IA/cliente.
- **Mejoras de Enrutamiento Departamental, Arbitraje de Casos, Workflows y Conversaciones (`department-routing.service.ts`, `case-arbitration.service.ts`, `process-buffered-messages.use-case.ts`, `list-conversations.use-case.ts`, `receive-inbound-message.use-case.ts`)**:
  - Refinamientos en detección/adopción de departamento, plantillas de respuesta (`resolve-reply-template.ts`), workflows (`sales`, `home-relocation`, `general-inquiry`) y pruebas unitarias correspondientes (`test/`).
- **Coexistencia SSO JWT con ERP Corporativo (`erp-sso-jwt.verifier.ts`, `auth.router.ts`, `container.ts`, `.env`)**:
  - Agregado `POST /api/auth/sso-exchange` para validar el JWT firmado por `ERP_sys_backend` (`ERP_JWT_SECRET` / `JWT_SECRET`), verificar permiso sobre el módulo `isp` (`isSuperAdmin` o `modules.includes("isp")`), mapear el rol (`admin` / `manager` / `agent`), emitir sesión real en Redis y responder `{ data, token }` + cookie de sesión.
  - Configurado `PORT=4200` en desarrollo para coexistir en la misma suite sin colisión con `CRM_sys_frontend` (`3000`), `ERP_sys_frontend` (`3100`), `CRM_sys_backend` (`4000`) y `ERP_sys_backend` (`4100`).

## [0.2.19] - 2026-11-18

### Fixed & Improved
- **Transferencia Directa de Casos a Personal del Mismo Departamento (`transfer-case.use-case.ts`, `test/cases/use-cases/transfer-case.use-case.test.ts`)**:
  - *Contexto y Requerimiento*:
    Los operadores y supervisores de área requieren transferir casos manualmente a compañeros de su mismo departamento (por ejemplo, reasignación de casos en Facturación o Cartera para seguimiento histórico o continuidad de atención), aun cuando la cuenta del asesor destino se encuentre temporalmente inactiva (`active: false`).
  - *Problema Previo*:
    `TransferCaseUseCase` evaluaba `if (!assignedAgent || !assignedAgent.active)` arrojando una excepción HTTP 404 (`Agente destino ${input.toAgentId} no encontrado o inactivo`), bloqueando transferencias manuales intencionales dentro del propio equipo.
  - *Resolución y Justificación*:
    1. **Eliminación de Restricción Restrictiva**: Se modificó la validación para exigir únicamente que el agente exista en base de datos (`if (!assignedAgent)`), permitiendo derivar el caso al asesor especificado independientemente de su estado de activación.
    2. **Pruebas Automatizadas**: Se incorporó el test unitario `"permite transferir directamente a un usuario del departamento aunque esté inactivo (active: false)"` en `test/cases/use-cases/transfer-case.use-case.test.ts`, asegurando la asignación del `assignedAgentId` y la preservación del `departmentId` con 8/8 pruebas en verde.

- **Middleware CORS Universal y Soporte de Credenciales en Entornos Locales (`cors.middleware.ts`, `container.ts`, `.env`)**:
  - *Contexto y Problema*:
    Al acceder al frontend desde puertos locales alternativos (como `http://localhost:8080`), las solicitudes HTTP del navegador (`/api/auth/me`, `/api/departments`, `/api/auth/login`) eran bloqueadas por CORS con el error: `Response to preflight request doesn't pass access control check: The value of the 'Access-Control-Allow-Credentials' header in the response is '' which must be 'true' when the request's credentials mode is 'include'`.
  - *Causas Raíz*:
    1. La lista blanca estricta de orígenes no contemplaba puertos de desarrollo dinámicos distintos a `5173`.
    2. Las peticiones preflight `OPTIONS` no emitían de manera consistente `Access-Control-Allow-Credentials: true` ni `Access-Control-Max-Age` al reflejar el origen, provocando que el navegador abortara la petición previa a la autenticación.
    3. `FRONTEND_URL` no se propagaba dinámicamente desde el contenedor de inyección de dependencias hacia el middleware CORS.
  - *Resolución y Justificación*:
    1. **Soporte Dinámico de Orígenes Locales**: Se implementó la verificación regex `isLocalOrigin` (`/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i`), permitiendo cualquier puerto local de forma segura en entornos de desarrollo y pruebas.
    2. **Propagación de `FRONTEND_URL`**: En `container.ts`, se actualizó la invocación a `createCors(env.CORS_ALLOWED_ORIGINS, env.NODE_ENV, env.FRONTEND_URL)`.
    3. **Preflight y Credenciales Robustas**: Se garantiza la emisión de `Access-Control-Allow-Credentials: true`, `Access-Control-Max-Age: 86400` y respuesta `204 No Content` para cualquier solicitud `OPTIONS`.

- **Corrección de Entrypoint para Ejecución de Producción (`package.json`)**:
  - *Problema*: `package.json` referenciaba `"main": "dist/index.js"` y `"start": "node dist/index.js"`. Debido a la presencia de `test` y `scripts` en el proyecto TypeScript, `tsc` compila manteniendo la estructura bajo `dist/src/index.js`, lo que provocaba un fallo fatal `Cannot find module` al iniciar en modo compilado.
  - *Resolución*: Se ajustaron `"main"` y `"start"` a `dist/src/index.js`.

## [0.2.18] - 2026-11-16

### Fixed & Improved
- **Adopción Automática de Departamento Especializado al Reclamar o Responder Casos de General / Triage (`claim-case.use-case.ts`, `reply-as-human.use-case.ts`, `general-department.helper.ts`, `test/escalation/claim-triage-case.test.ts`)**:
  - *Contexto y Problema*:
    Cuando una conversación era derivada a la bandeja general por falta de clasificación o por mensajes no procesables (ej. notas de voz sin transcripción o fallbacks de triage), el ticket quedaba etiquetado con la pastilla naranja `GENERAL`. Al ser tomado o respondido por un asesor especializado (por ejemplo, Emilie Matiz del departamento de `Facturación`), el sistema asignaba al asesor pero mantenía permanentemente la pastilla `GENERAL` en lugar de mostrar `FACTURACIÓN`, lo que generaba confusión visual y descuadraba las métricas y filtros por área.
  - *Causas Raíz*:
    1. En `ClaimCaseUseCase`, la resolución del departamento utilizaba el operador de coalescencia nula: `const targetDepartmentId = aggregate.case.departmentId ?? agent.primaryDepartmentId ?? null;`. Como `departmentId` ya apuntaba al UUID del departamento `General` (resuelto por el fallback de escalación), el `primaryDepartmentId` del asesor era ignorado por completo.
    2. La condición para invocar `applyTransition` exigía `aggregate.case.status !== nextStatus || (aggregate.case.departmentId === null && targetDepartmentId !== null)`. Si el caso ya tenía departamento General (no `null`) o el estado ya era `HUMAN_ACTIVE`, no se aplicaba ninguna transición de departamento en base de datos.
    3. `ReplyAsHumanUseCase` no verificaba si el caso activo se encontraba en `General` o `Triage` al momento de enviar una respuesta de agente humano.
  - *Resolución y Justificación*:
    1. **Helper de Detección de General/Triage (`isGeneralDepartment`)**: Se introdujo una función en `general-department.helper.ts` que identifica si un `departmentId` es nulo (pool de triage) o si corresponde a cualquiera de los slugs y nombres de fallback general (`general`, `atencion`, `atencion-al-cliente`, `recepcion`).
    2. **Adopción Inmediata en Claim**: En `ClaimCaseUseCase`, si el caso se encuentra en triage o en `General` y el agente posee un departamento primario especializado, `targetDepartmentId` adopta inmediatamente `agent.primaryDepartmentId`. Además, se actualiza la condición a `aggregate.case.departmentId !== targetDepartmentId` para persistir la transición en la tabla `case` y actualizar el registro en `escalation`.
    3. **Adopción al Responder**: En `ReplyAsHumanUseCase`, al enviar una respuesta humana se evalúa el caso activo; si aún reside en General o Triage, se actualiza de forma automática al departamento primario del asesor actuante.
    4. **Protección de Departamentos Técnicos**: Si el caso ya se encontraba clasificado en un área técnica específica (por ejemplo, `Soporte Técnico`), la asignación directa o respuesta no lo sobrescribe, reservando el cambio de área técnica exclusivamente a la acción explícita de `Transferir / Delegar` (`TransferCaseUseCase`).
    5. **Pruebas Automatizadas**: Se ampliaron los tests en `test/escalation/claim-triage-case.test.ts` validando la adopción de Facturación desde General al reclamar, la adopción al responder, y la preservación de departamentos técnicos legítimos.

- **Soporte Multi-Línea y Acumulación de Deudas en Estados Anulados, Cortados y Retirados en Consulta de Saldo (`n8n/check-balance.json`)**:
  - *Contexto y Problema*:
    En el flujo de consulta de saldo (`check-balance`), cuando un cliente con el mismo número de cédula poseía múltiples contratos o registros con estados distintos a `ACTIVO` (por ejemplo contratos `CORTADO`, `ANULADO` o `RETIRADO` con saldo pendiente en la columna `DEBE`), el sistema solo tomaba la primera fila que cumpliera una condición restrictiva o devolvía 0.00, omitiendo deudas acumuladas de contratos previos.
  - *Resolución y Justificación*:
    Se actualizó el nodo de consolidación de datos del workflow de n8n para iterar la totalidad de filas devueltas (`$input.all()`), sumando de forma acumulativa todo saldo pendiente (`DEBE > 0`) sin importar si el contrato se encuentra en estado `ACTIVO`, `CORTADO`, `ANULADO` o `RETIRADO`, garantizando que el saldo final informado al cliente y a los asesores refleje la deuda total real consolidada.

- **Corrección de Error 500 por Mocks Parciales de `CaseRepositoryPort` en CI/CD (`reply-as-human.use-case.ts`, `general-department.helper.ts`, `local-media-storage.test.ts`, `campaign-file-parser.service.ts`, `campaign-use-cases.spec.ts`)**:
  - *Contexto y Problema*:
    Durante la ejecución del pipeline automatizado de GitHub Actions (`test-and-deploy`) en la rama `develop`, la suite de pruebas unitarias falló con `exit code 1` debido a la aserción:
    `AssertionError: expected 500 to be 201 > test/conversations/local-media-storage.test.ts:269:27`.
    671 pruebas pasaron en verde y únicamente falló el test de envío de adjuntos multimedia desde la bandeja de asesor.
  - *Causas Raíz*:
    1. En `test/conversations/local-media-storage.test.ts`, la prueba utilizaba un mock parcial de `CaseRepositoryPort` que incluía únicamente `getAutomationState`, `setAutomationEnabled` y `appendEvent`, pero no definía los métodos `findById` ni `listByConversation`.
    2. Al invocarse `reply-as-human.use-case.ts`, el nuevo flujo de adopción de departamento intentaba ejecutar `caseRepo.findById(effectiveCaseId)`. Al ser indefinido en el mock, se produjo una excepción no controlada (`TypeError: caseRepo.findById is not a function`), resultando en una respuesta HTTP `500 Internal Server Error` capturada por Express.
  - *Resolución y Justificación*:
    1. **Blindaje Defensivo en Casos de Uso (`reply-as-human.use-case.ts`)**: Se incorporaron validaciones estrictas con `typeof caseRepo.findById === "function"`, `typeof caseRepo.listByConversation === "function"`, `typeof caseRepo.applyTransition === "function"` y `typeof agentRepo.findById === "function"` antes de invocar cualquier método opcional sobre los repositorios inyectados, garantizando total resiliencia frente a mocks parciales en pruebas y llamadas desacopladas.
    2. **Blindaje en Helper de Departamento (`general-department.helper.ts`)**: Se añadió protección defensiva en `isGeneralDepartment` para verificar que `departmentRepo` cuente con el método `findById` antes de consultarlo.
    3. **Completitud del Mock en Pruebas (`local-media-storage.test.ts`)**: Se añadieron `findById: vi.fn().mockResolvedValue(null)` y `listByConversation: vi.fn().mockResolvedValue([])` al mock del repositorio de casos.
    4. **Depuración de Warnings de Linter**: Se corrigió el escape redundante `\.` dentro de la clase de caracteres en `campaign-file-parser.service.ts` y se removieron importaciones sin uso en `campaign-use-cases.spec.ts`.

## [0.2.17] - 2026-11-16

### Fixed & Improved
- **Auditoría Forense de Turnos de Asesores (Switch ON / OFF) y Trazabilidad Administrativa (`update-agent-availability.use-case.ts`, `update-agent.use-case.ts`, `auth.router.ts`, `agents.router.ts`, frontend `audit-event.ts`, `AuditLogView.tsx`)**:
  - *Contexto y Problema*:
    En el panel de supervisión y control operativo (`/auditoria`), no existía un registro explícito e identificable cuando un asesor abría su turno (switch de asignación automática en ON) o lo cerraba/pausaba (switch en OFF). Cuando un asesor cambiaba su disponibilidad, se emitía una acción genérica sin indicación de estado, y cuando un administrador modificaba el switch desde el directorio de agentes (`/usuarios`), únicamente se registraba `AGENT_UPDATED` con metadatos genéricos de cambio de campos (`changed: ["autoAssignEnabled"]`), impidiendo auditorías de cumplimiento horario y control laboral.
  - *Causas Raíz*:
    1. `UpdateAgentAvailabilityUseCase` registraba la acción genérica `AGENT_AVAILABILITY_CHANGED` sin indicar el estado del switch ni los diferenciales de estado estructurados (`beforeState` / `afterState`).
    2. `UpdateAgentUseCase` no detectaba la transición de `autoAssignEnabled` al ser modificado por administradores, omitiendo un evento de inicio o fin de turno asociado al agente objetivo.
    3. `auth.router.ts` y `agents.router.ts` no propagaban los datos de red del actor (`ipAddress`, `userAgent`, `correlationId`) en estas operaciones de disponibilidad.
  - *Resolución y Justificación*:
    1. **Acciones Explícitas de Turno**: Se crearon y registraron las acciones de auditoría `AGENT_SHIFT_STARTED` (cuando `autoAssignEnabled` pasa a `true` / Switch ON) y `AGENT_SHIFT_ENDED` (cuando pasa a `false` / Switch OFF), categorizadas como `operational`.
    2. **Metadatos y State Diff Enriquecidos**: Cada evento registra `switch: "ON" | "OFF"`, `shiftStatus: "OPEN" | "CLOSED"`, `previousAutoAssign`, `currentAutoAssign`, descripción legible en lenguaje natural, y los estados completos `beforeState` y `afterState` para el visor de diferencias.
    3. **Trazabilidad de Cierre por Cierre de Sesión**: En `auth.router.ts`, el cierre de sesión (`POST /api/auth/logout`) desactiva automáticamente la disponibilidad del asesor registrando `AGENT_SHIFT_ENDED` antes de `AGENT_LOGOUT`, evitando que agentes desconectados queden con turno abierto en base de datos.
    4. **Auditoría de Modificación por Administrador**: En `UpdateAgentUseCase`, cuando un admin cambia el switch de un agente desde la tabla de usuarios, se genera un evento `AGENT_SHIFT_STARTED` o `AGENT_SHIFT_ENDED` asociando al administrador como `actorId`, con `changedByAdmin: true` y el nombre y correo del asesor objetivo en los metadatos.
    5. **Trazabilidad de Red**: Se agregaron `ipAddress`, `userAgent` y `correlationId` en la invocación de `updateAvailability` y `updateAgent`.

- **Corrección de Error 500 (Doble Cláusula `WHERE`) y Resolución de Departamentos en Filtro de Auditoría (`audit.repository.pg.ts`, `reply-as-human.use-case.ts`, `complete-case.use-case.ts`, `test/audit/audit-repository-pg.unit.test.ts`)**:
  - *Contexto y Problema*:
    Al aplicar un filtro por área/departamento (por ejemplo, "Facturación") en la sección de Auditoría & Logs (`/auditoria`), la petición HTTP fallaba con un error `500 Internal Server Error`, disparando la notificación toast roja *"Error interno inesperado"* y no mostrando información del área. Adicionalmente, casi todos los eventos históricos de atención y respuestas figuraban en la tabla con departamento `Global / N/A`, y al filtrar por área no aparecían las actividades realizadas por los asesores de dicho departamento.
  - *Causas Raíz*:
    1. **Sintaxis SQL Inválida en Estadísticas (`AuditRepositoryPg.getStats`)**: Al filtrar por `departmentId`, `from` o `to`, la variable `whereSql` generaba `WHERE a.department_id = $1`. Posteriormente, la consulta de `topActors` concatenaba literalmente `WHERE a.actor_id IS NOT NULL` a continuación de `${whereSql}`, resultando en dos cláusulas `WHERE` contiguas (`... WHERE department_id = $1 WHERE a.actor_id IS NOT NULL ...`). PostgreSQL rechazaba la consulta con `syntax error at or near "WHERE"`.
    2. **Eventos con `department_id` Nulo**: Casos de uso como `ReplyAsHumanUseCase` (`CONVERSATION_REPLY`) y `CompleteCaseUseCase` (`CASE_COMPLETED`) no enviaban el `departmentId` a `auditRepo.record`, guardando `department_id = null` en la base de datos a pesar de que el caso o el asesor pertenecían a un área específica.
  - *Resolución y Justificación*:
    1. **Unificación de Condiciones `WHERE`**: En `getStats()`, las cláusulas condicionales se consolidan en un único arreglo (`actorWhereClauses = [...whereClauses, "a.actor_id IS NOT NULL"]`) unidas mediante `AND`, garantizando sintaxis SQL válida en todos los escenarios de filtrado.
    2. **Resolución Jerárquica con `COALESCE`**: En `list()` y `getStats()`, se implementó `COALESCE(a.department_id, ag.primary_department_id)` junto con `LEFT JOIN department ag_d ON ag_d.id = ag.primary_department_id`. Si un evento no tiene departamento explícito, el sistema lo asocia automáticamente al área del asesor actuante (`primaryDepartmentId`), mostrando el nombre del departamento (ej. "Facturación") en la tabla y permitiendo que el filtro por área devuelva todas las actividades de su personal.
    3. **Persistencia Directa de Departamento**: Se actualizó `reply-as-human.use-case.ts` y `complete-case.use-case.ts` para resolver e insertar siempre el `departmentId` del caso o del asesor al registrar eventos en `audit_event`.
    4. **Pruebas Unitarias de Repositorio**: Se creó la suite `test/audit/audit-repository-pg.unit.test.ts` con mock de `Pool` que valida que las consultas generadas por `getStats` y `list` con filtros de departamento no tengan doble `WHERE` y contengan los `JOIN` y `COALESCE` requeridos.

- **Eliminación de Asignación Forzada a Asesores Desconectados en Transferencias (`transfer-case.use-case.ts`, `auto-assign-agent.service.ts`, `test/cases/use-cases/transfer-case.use-case.test.ts`)**:
  - *Contexto y Problema*:
    Al transferir un caso a otra área con la opción por defecto *"Auto-asignar automáticamente (menor carga)"* o sin seleccionar asesor específico, el caso se asignaba forzosamente a personal que se encontraba fuera de turno o desconectado (por ejemplo, Sara Terán en Facturación con `autoAssignEnabled = false`). Además, el mensaje de sistema en la conversación afirmaba falsamente que el operador que realizó la transferencia había derivado personalmente el caso a ese asesor específico (`"Caso transferido al área Facturación (Sara Terán) por Admin Global..."`), confundiendo a los clientes y al equipo.
  - *Causas Raíz*:
    1. En `AutoAssignAgentService`, existía la opción `fallbackToAnyActive: true`, que ante la falta de asesores con turno abierto (`autoAssignEnabled === true`), seleccionaba a cualquier agente activo del área sin importar si estaba disponible para recibir casos.
    2. En `TransferCaseUseCase`, se pasaba `fallbackToAnyActive: true` incondicionalmente, obligando la asignación a un agente desconectado en lugar de dejar el ticket en cola para el personal en turno.
    3. El mensaje de sistema concatenaba el nombre del agente auto-asignado en la misma oración de la transferencia ejecutada por el operador.
  - *Resolución y Justificación*:
    1. **Eliminación Definitiva de `fallbackToAnyActive`**: Se removió el parámetro y la lógica de fallback en `AutoAssignAgentService`. La auto-asignación exige estrictamente `active === true && autoAssignEnabled === true`. Si ningún asesor del área tiene el turno abierto, el servicio retorna `null`.
    2. **Encolamiento Seguro de Casos Transferidos**: En `TransferCaseUseCase`, si ningún asesor del área destino está en turno, el caso se transfiere de forma segura manteniéndose en estado `ESCALATED` con escalación en `PENDING` para ser asignado en cuanto un asesor active su turno o lo reclame.
    3. **Desacoplamiento de Mensajes de Sistema**: El mensaje generado para el operador transfiere formalmente el caso al área (`"Caso transferido al área Facturación por Admin Global. Motivo: ..."`). Si el sistema auto-asigna a un asesor en turno, se emite el evento de asignación correspondiente sin atribuir la elección al operador.

## [0.2.16] - 2026-11-13

### Fixed & Improved
- **Resolución Definitiva de Normalización de Teléfonos y Extracción de `_id` de MongoDB en Zernio (`zernio-sender.http.ts`, `container.ts`, `zernio-webhook.router.ts`, `zernio-history.gateway.http.ts`, frontend `customer-service-window.ts`, `delivery-error.ts`)**:
  - *Contexto y Problema*:
    A pesar de las mejoras previas, los asesores humanos continuaban recibiendo el error HTTP `400 Bad Request`: `{"error":"WhatsApp conversations must start with an approved template...","code":"TEMPLATE_REQUIRED"}` al responder a clientes cuyas conversaciones se habían originado horas antes (por ejemplo, clientes que escribieron a las 05:52 a.m. o 07:50 a.m. y recibieron respuesta a las 11:56 a.m., con solo 4-6 horas transcurridas). Además, la interfaz continuaba bloqueando el chat mostrando el banner *"VENTANA DE 24H INACTIVA"* y la tarjeta de error *"Ventana de WhatsApp (24h) cerrada (Requiere plantilla)"*, impidiendo enviar texto libre a pesar de que la ventana de Meta estaba 100% activa.
  - *Causas Raíz Identificadas*:
    1. **Discrepancia en Formatos de Teléfono (Claves Desalineadas)**: En Ecuador, los números móviles poseen 3 representaciones: internacional (`593995848829`, 12 dígitos), nacional (`995848829`, 9 dígitos) y local con 0 (`0995848829`, 10 dígitos). Si Zernio o el webhook registraban el chat bajo un formato (ej. `995848829`) pero el sistema buscaba el número internacional (`593995848829`), la coincidencia de clave en memoria y Redis resultaba nula (`undefined`), provocando que `resolveConversationId` retornara `null`.
    2. **Identificadores `_id` de MongoDB vs `id` Virtual**: Los endpoints de la API de Zernio devuelven documentos de MongoDB serializados directamente en JSON donde la clave primaria es `_id` y no `id`. Al invocar `item.id`, este valor era `undefined`, por lo que la función `registerConversation(participant, item.id)` no guardaba nada en caché ni en Redis.
    3. **Búsqueda sin Paginación en Zernio (`searchConversationInZernio`)**: Al fallar la coincidencia exacta de la búsqueda directa, el listado general consultaba una única página de 100 conversaciones sin utilizar el cursor de paginación (`nextCursor`). En un sistema con más de 2,300 conversaciones, cualquier cliente fuera de los primeros 100 registros nunca era indexado.
    4. **Falta de Precarga en Arranque**: Tras un reinicio o despliegue del backend, las conversaciones previas no estaban en Redis hasta que llegara un nuevo webhook entrante. Si el operador respondía antes de un nuevo mensaje del cliente, la caché estaba vacía.
    5. **Falso Positivo de Ventana 24h en Frontend (`customer-service-window.ts`)**: En el frontend, la función `isWhatsAppSessionWindowError` catalogaba cualquier error que contuviera la palabra `"template"` o `"plantilla"` como una expiración de 24 horas (`131047`). Al fallar el envío con `TEMPLATE_REQUIRED`, el frontend marcaba el mensaje como fallido por 24h, lo que a su vez activaba `isCustomerServiceWindowClosed = true` y bloqueaba la interfaz con el banner amarillo.
  - *Resolución y Justificación*:
    1. **Normalización Multi-Variante (`getPhoneVariations`)**: Se implementó una función que descompone y genera simultáneamente todas las variantes válidas de un número (`593...`, `09...`, `9...`). Tanto `registerConversation` como `resolveConversationId` almacenan e indexan todas las variantes en memoria y en Redis (`zernio:conv:${v}`), garantizando un match exacto sin importar el formato enviado por Zernio o ingresado en la base de datos.
    2. **Soporte Universal de Identificadores y Participantes**: Se incorporaron los extractores robustos `extractConversationId` (que evalúa `item.id`, `item._id` y `item.conversationId`) y `extractParticipantPhone` (que recorre `participantId`, `participantPhone`, `participant.phone`, `recipient.phone`, `phone`, `metadata.phone`, etc.), asegurando que ningún dato devuelto por la API de Zernio se pierda.
    3. **Búsqueda Paginada con Cursor en Zernio**: Se rediseñó `searchConversationInZernio` para recorrer con cursor hasta 5 páginas consecutivas (`limit=100`, hasta 500 conversaciones escaneadas), indexando en caliente todas las conversaciones encontradas y retornando de inmediato el ID tan pronto se produce la coincidencia con cualquiera de las variantes del teléfono.
    4. **Precarga Proactiva al Iniciar (`preloadRecentConversations`)**: Al inicializar el contenedor del backend (`container.ts`), se dispara en segundo plano la precarga de las conversaciones más recientes de Zernio hacia Redis y memoria, de modo que cualquier chat activo queda listo para recibir respuestas humanas sin demoras ni llamadas síncronas bloqueantes.
    5. **Alineación de Reglas de Ventana de 24h en Frontend**: Se ajustó `customer-service-window.ts` y `delivery-error.ts` en el frontend para que únicamente los errores que contengan marcadores reales de tiempo (`131047`, `24 hours`, `customer service window`, `re-engagement`) sean tratados como ventana cerrada, distinguiendo claramente los requerimientos de plantilla en creación de chat sin alterar el cómputo de la ventana de atención activa.

- **Corrección de Rama Duplicada en Cadena Condicional de `sendMedia` en CI/CD (`zernio-sender.http.ts`)**:
  - *Contexto y Problema*:
    Durante la ejecución del pipeline automatizado de GitHub Actions (`test-and-deploy`), la etapa de compilación y verificación estricta de TypeScript falló con `exit code 1`, reportando el error `src/core/modules/conversations/infrastructure/zernio/zernio-sender.http.ts#L786: This branch can never execute. Its condition is a duplicate or covered by previous conditions in the if-else-if chain`.
  - *Causa Raíz*:
    Al incorporar el reintento de auto-recuperación ante `TEMPLATE_REQUIRED` dentro de `sendMedia`, la cláusula condicional `else if (!existingConversationId && response.status === 400 && ...)` quedó replicada dos veces dentro de la misma estructura `if-else-if` (una tras el bloque de *conversación no encontrada* y otra tras el de *cuenta no encontrada*), originando una rama inalcanzable (dead code) detectada por el linter.
  - *Resolución y Justificación*:
    Se depuró la estructura de control en `sendMedia`, removiendo la rama redundante y dejando una secuencia estrictamente unificada: 1) reintento por `404 conversation not found`, 2) auto-recuperación de ID y reintento por `400 TEMPLATE_REQUIRED`, y 3) refresco de credenciales por `404 account not found`. Esto garantiza la aprobación del build en el CI/CD preservando la resiliencia del envío de archivos adjuntos.

- **Persistencia en Redis y Auto-Recuperación de Conversaciones en Zernio ante Falso Positivo de Ventana Cerrada (`zernio-sender.http.ts`, `container.ts`, `zernio-webhook.router.ts`, `meta-delivery-error.ts`)**:
  - *Contexto y Problema*:
    Al intentar responder un asesor humano (o enviar texto o archivos multimedia) a un cliente en WhatsApp vía Zernio dentro de la ventana de atención activa (por ejemplo, habiendo transcurrido apenas 3 horas desde el último mensaje entrante del cliente), la entrega fallaba con un error HTTP `400 Bad Request`: `{"error":"WhatsApp conversations must start with an approved template, or with a Direct Send utility message...","code":"TEMPLATE_REQUIRED"}`. En la interfaz web, el sistema alertaba erróneamente *"Ventana de WhatsApp (24h) cerrada (Requiere plantilla)"* con el banner amarillo *"VENTANA DE 24H INACTIVA"*, impidiendo la comunicación a pesar de que la ventana de 24 horas estaba completamente abierta y de que en el panel oficial de Zernio la conversación figuraba sin ningún error.
  - *Causa Raíz*:
    1. En `zernio-sender.http.ts`, el mapa de asociación entre el número de teléfono del cliente (`waPhone`) y el identificador de conversación de Zernio (`conversationId`) se guardaba exclusivamente en memoria RAM volátil (`private readonly conversationIdCache = new Map()`). Ante cualquier reinicio, despliegue o reciclaje del proceso Node.js, dicha caché se borraba.
    2. Al ocurrir un fallo de caché en memoria, `resolveConversationId` intentaba consultar las conversaciones a Zernio vía `GET /inbox/conversations?platform=whatsapp` sin enviar el identificador de cuenta `accountId`, sin parámetro de búsqueda `search`, y sin paginación (limitándose a la primera página de 10-20 resultados). Al existir cientos de chats, el contacto no figuraba en esa primera página.
    3. Al no encontrar el `conversationId`, el remitente asumía erróneamente que la conversación no existía en Zernio y ejecutaba una petición a `POST /inbox/conversations` (endpoint para *crear e iniciar* un chat nuevo desde cero). Dado que las políticas de Meta exigen que todo inicio de conversación nueva por parte de la empresa se realice mediante plantillas aprobadas, Zernio rechazaba la llamada con `400 TEMPLATE_REQUIRED`.
    4. En `meta-delivery-error.ts`, la función `is24HourWindowError` consideraba erróneamente cualquier mensaje que contuviera `"template"` y `"required"` como una expiración de la ventana de 24 horas (error Meta 131047), traduciéndolo como *"Ventana de 24 horas cerrada: Han transcurrido más de 24h..."*, generando una falsa alarma que confundía a los operadores.
  - *Resolución y Justificación*:
    1. **Persistencia Distribuida en Redis (`zernio-sender.http.ts`, `container.ts`)**: Se inyectó `redisClient` en el constructor de `ZernioSenderHttp` y se implementó almacenamiento bidireccional (`zernio:conv:${cleanPhone}` y `zernio:phone:${conversationId}`) con retención TTL de 30 días (`2592000s`). Cualquier reinicio del backend preserva ahora el identificador de la conversación en Zernio.
    2. **Búsqueda Activa por Teléfono en Zernio (`searchConversationInZernio`)**: Se implementó una consulta que envía `accountId` y el término de búsqueda `search`, evaluando variantes del número con y sin prefijo internacional (ej. `593990931770`, `990931770` y `0990931770`), con fallback automático a listado ampliado (`limit=100`) si el buscador no indexó el contacto de inmediato.
    3. **Mecanismo de Auto-Recuperación y Reintento Transparente (`sendText` y `sendMedia`)**: Si al despachar texto o adjuntos Zernio responde `400 TEMPLATE_REQUIRED` en un intento de creación de chat, el adaptador no falla de inmediato; ejecuta una búsqueda profunda en Zernio para localizar la conversación existente y reintenta de forma automática la entrega a través del endpoint correcto (`POST /inbox/conversations/:id/messages`), entregando el mensaje sin requerir plantilla ni generar errores al asesor.
    4. **Enriquecimiento del Webhook de Zernio (`zernio-webhook.router.ts`)**: Se amplió la extracción del `conversationId` y `participant` abarcando todas las propiedades posibles del payload (`message.conversationId`, `data.conversationId`, `senderPhoneNumber`, `recipient.phone`, `participantId`, etc.) para registrar la conversación en Redis y memoria desde el primer mensaje entrante o saliente.
    5. **Desambiguación de Errores de Entrega (`meta-delivery-error.ts`)**: Se ajustó `is24HourWindowError` para exigir menciones explícitas de tiempo o ventana (`131047`, `24 hours`, `customer service window`, `re-engagement`), y se creó una categoría separada para `TEMPLATE_REQUIRED` en inicio de conversación, eliminando falsas alarmas de ventana de 24 horas cerrada cuando la ventana sigue abierta.
- **Corrección de Error 400 Bad Request en Guardado de Departamentos y Sanitización de Casos Mock (`departments.router.ts`, `update-department.use-case.ts`, frontend `DepartmentsDirectoryPanel.tsx`, `department-mocks.ts`, `department-routing.test.ts`)**:
  - *Contexto y Problema*:
    Al intentar modificar o guardar cambios en un departamento desde el panel de administración (por ejemplo, en el área de "Facturación"), la petición HTTP `PUT /api/departments/:id` era rechazada con un error `400 Bad Request` (`VALIDATION_ERROR`, 510 bytes de respuesta), imposibilitando la configuración de límites, visibilidad o casos del área.
  - *Causa Raíz*:
    1. En el frontend, el módulo `department-mocks.ts` precargaba una plantilla estática de 33 motivos de atención con identificadores ficticios de cadena (`"mock-case-1"` a `"mock-case-33"`).
    2. Al guardar el departamento, `DepartmentsDirectoryPanel.tsx` enviaba esos 33 casos dentro del arreglo `cases` del cuerpo de la petición.
    3. En el backend, el validador Zod `caseItemSchema` exigía estrictamente `id: z.string().uuid().optional()`. Al recibir identificadores no UUID, Zod acumulaba 33 fallos `"Invalid uuid"` concatenados en el error de validación (510 bytes).
    4. Adicionalmente, si el frontend omitía el `id`, el caso de uso `UpdateDepartmentUseCase` borraba y recreaba todos los casos en PostgreSQL sin reconciliar por clave de intención, lo que generaba saltos de IDs y pérdida de referencias relacionales.
  - *Resolución y Justificación*:
    1. En `departments.router.ts`, se flexibilizó la validación del `id` con un transformador tolerante: `z.string().nullish().transform(val => (val && UUID_REGEX.test(val) ? val : undefined))`. Cualquier cadena que no cumpla el estándar UUIDv4 es saneada automáticamente a `undefined` sin rechazar la solicitud HTTP.
    2. En `caseItemSchema`, se agregó un valor por defecto seguro a `description` (`.default("Sin descripción").pipe(z.string().min(1))`) para prevenir rechazos si un caso nuevo no contiene texto descriptivo aún.
    3. En `update-department.use-case.ts`, se implementó la reconciliación por `intentKey`: si un caso enviado carece de `id` válido, el caso de uso busca si ya existe un registro con la misma clave de intención (`toIntentKey(item.label)`) en `existingCases`. Si coincide, se reutiliza su `id` existente de PostgreSQL, evitando ciclos innecesarios de eliminación y recreación.
    4. En el frontend (`DepartmentsDirectoryPanel.tsx` y `department-mocks.ts`), se eliminaron los IDs ficticios quemados (`"mock-case-X"`), se filtraron los IDs no UUID en `handleSubmit` y `toCaseItemForms`, y se priorizó la carga de casos reales persistidos en base de datos (`casesCache` o `dept.cases`) antes de mostrar la plantilla de respaldo.
    5. Se añadieron pruebas unitarias en `test/departments/department-routing.test.ts` para verificar la sincronización y resolución de casos por `intentKey`.

- **Enrutamiento por Defecto a "Cerradas" y Protección de Clientes en Atención Activa en Campañas Masivas (`campaign.repository.pg.ts`, `campaigns.router.ts`, `process-campaign-batch.use-case.ts`, frontend `CampaignWizardDialog.tsx`)**:
  - *Contexto y Problema*:
    1. Al despachar una campaña masiva por WhatsApp (por ejemplo, avisos de corte o facturación a más de 600 clientes), todas las conversaciones resultantes se creaban o actualizaban en estado `open`, abarrotando la "Bandeja de Abiertos" de los asesores con cientos de chats donde el destinatario aún no había respondido.
    2. Faltaba una política explícita para contactos incluidos en la campaña que ya contaban con una conversación en curso: existía el riesgo de cerrar intempestivamente la atención de un asesor o alterar el estado de un caso en proceso.
  - *Causa Raíz*:
    1. En `campaign.repository.pg.ts`, tanto el método de mapeo de filas (`mapCampaignRow`) como los valores por defecto (`defaultChatRouting`) tenían hardcodeado `initialStatus: "OPEN"`.
    2. El diálogo de creación de campañas del frontend (`CampaignWizardDialog.tsx`) enviaba el objeto `routingConfig: { chatStatus: "closed" }`, mientras que el backend esperaba exclusivamente `chatRouting: { initialStatus: "CLOSED" }`. Al no coincidir las claves, el backend caía en el valor por defecto erróneo (`"OPEN"`).
    3. En el worker de despacho de campañas (`process-campaign-batch.use-case.ts`), no se evaluaba la existencia de casos activos (`conv.activeCaseId`) antes de forzar el estado de la conversación.
  - *Resolución y Justificación*:
    1. En `campaign.repository.pg.ts`, se cambió el valor por defecto absoluto de `chatRouting.initialStatus` de `"OPEN"` a `"CLOSED"`.
    2. En `campaigns.router.ts`, se actualizó `createCampaignBodySchema` y la creación de campañas `POST /api/campaigns` para aceptar y normalizar tanto `chatRouting` como `routingConfig` (`chatStatus: "closed"` -> `initialStatus: "CLOSED"`), forzando `"CLOSED"` por defecto si no se especifica.
    3. **Protección de Clientes con Atención Activa (`activeCaseId`)**: En `process-campaign-batch.use-case.ts`, antes de alterar el estado de la conversación, el worker verifica si el cliente tiene un caso activo en curso (`conv.activeCaseId`):
       - **Cliente en Atención Activa**: Si el contacto está siendo atendido por un asesor humano o por la IA, el mensaje de la campaña se entrega normalmente en su WhatsApp y se anexa al historial de la conversación vinculándolo a su `activeCaseId`. **No se modifica el estado de la conversación a `"closed"`**, preservando intacta la sesión de atención y el trabajo del asesor (salvo que la campaña tenga encendido explícitamente `forceChatUpdate: true`).
       - **Cliente sin Caso Activo o con Caso Resuelto (`COMPLETED`/`CANCELLED`)**: La conversación se enruta limpiamente a la pestaña de **"Cerradas"** (`status: "closed"`), manteniendo despejada la bandeja operativa.
       - **Respuesta Posterior del Cliente**: Si el cliente contesta al mensaje de la campaña en WhatsApp, `ReceiveInboundMessageUseCase` detecta el mensaje entrante, traslada automáticamente la conversación a `"open"` en tiempo real y la IA interpreta su solicitud tomando en cuenta el texto previo de la campaña.
    4. En el frontend (`CampaignWizardDialog.tsx`), se garantizó el envío explícito de `chatRouting: { initialStatus: "CLOSED" }` y `routingConfig: { chatStatus: "closed" }`.

- **Atribución y Trazabilidad del Asesor en Envío Manual de Plantillas de WhatsApp (`conversations.router.ts`, `process-buffered-messages.use-case.ts`, frontend `ChatMessageItem.tsx`)**:
  - *Contexto y Problema*:
    Cuando un asesor enviaba manualmente una plantilla de Meta desde el chat de una conversación (por ejemplo, para reanudar la ventana de 24 horas o enviar una notificación formal), la cabecera de la burbuja mostraba la etiqueta genérica *"📢 PLANTILLA / CAMPAÑA"*, sin mostrar el nombre de la persona que estaba atendiendo.
  - *Causa Raíz*:
    1. En `conversations.router.ts` (`POST /api/conversations/:id/template`), el registro del mensaje saliente se insertaba con `agentId: null`.
    2. En `ChatMessageItem.tsx`, cualquier mensaje que tuviera un pie de plantilla (`caption?.startsWith("template:")`) se catalogaba incondicionalmente como una campaña automatizada sin asesor.
    3. Si se agregaba `agentId` sin precauciones, el detector de inactividad de asesores (`process-buffered-messages.use-case.ts`) podía interpretar el envío de la plantilla como una conversación humana activa y silenciar al bot de IA por 24 horas (`HANDOFF_INACTIVITY_HOURS`) si el cliente respondía horas después.
  - *Resolución y Justificación*:
    1. En `conversations.router.ts`, se asignó `agentId: agent.id` a partir de la sesión autenticada del asesor (`req.agent`).
    2. En `process-buffered-messages.use-case.ts`, se incorporó la regla `!isTemplateMessage` en la verificación de `isRealHumanAgent`. De este modo, una plantilla oficial enviada para contactar al cliente no silencia la capacidad de la IA de intervenir si el cliente formula una consulta posterior.
    3. En el frontend (`ChatMessageItem.tsx`), si el mensaje fue enviado por un asesor humano (`hasHumanAgent`), la cabecera muestra claramente el nombre del asesor que realizó el envío junto con una insignia sutil `🏷️ Plantilla`, reservando la etiqueta de `📢 Campaña Masiva` exclusivamente para despachos desatendidos del sistema.

## [0.2.15] - 2026-11-12

### Added & Improved
- **Módulo Telegram Ops & Centinela Ejecutivo (`src/core/modules/telegram`)**: Implementación completa de supervisión operativa por Telegram Bot API con arquitectura hexagonal:
  - **Gateway HTTP resiliente (`TelegramGatewayHttp`)**: Resolución dinámica de `botToken` mediante `getToken` (leyendo cambios guardados sin reiniciar el proceso e ignorando tokens enmascarados `•`/`*`), autodetección de grupos recientes (`getRecentChats`), manejo automático de migración de grupo a supergrupo (`migrate_to_chat_id` con auto-persistencia en `defaultChatId`) y fallback automático a texto plano cuando Telegram rechaza formato HTML (`400 Bad Request` por entidades).
  - **Centinela Reactivo (`TelegramAlertWatcherService`, `CheckSystemAlertsUseCase`, `AlertCooldownCacheService`)**: Evaluación periódica de brechas SLA (`SLA`), caídas masivas por sector/OLT (`INFRASTRUCTURE`) y saturación de colas (`QUEUE`) con reglas configurables (`alertRules`), simulación por categoría (`/api/admin/settings/telegram/test-alert`) y deduplicación por cooldown.
  - **Pulso Operativo Programado (`TelegramDigestSchedulerService`, `SendTelegramDigestUseCase`)**: Programación horaria por zona horaria (`timeZone`, default `America/Guayaquil`) con sondeo cada 15 segundos, verificación inicial al segundo 1 tras arranque, ventana de tolerancia de 3 minutos (`graceMinutes: 3`) y lock distribuido en Redis (`telegram:digest-slot:*`) para evitar pérdidas ante reinicios o duplicados entre réplicas.
  - **Webhook Bidireccional & Copilot IA (`POST /api/v1/telegram/webhook`, `HandleTelegramWebhookUseCase`, `TelegramAiCopilotAdapter`, `AnswerTelegramCopilotQuestionUseCase`)**: Soporte de comandos (`/resumen`, `/sla`, `/agentes`) y botones interactivos. Clasificación semántica con IA cubriendo métricas comerciales/ventas, facturación, soporte técnico, FCR y desglose por departamentos; grounding determinístico en PostgreSQL (conteo global de atención humana activa y asesores disponibles reales) y sanitización/balanceo de HTML con `sanitizeTelegramHtml`.
  - **Snapshot Ejecutivo Web (`GET /analitica`, `/analitica/snapshot`) y Redirecciones SPA**: Panel HTML oscuro responsivo en tiempo real (con soporte `?format=json`) y redirecciones HTTP `302` desde `/cases/:caseId`, `/bandeja` y `/configuracion` hacia `frontendUrl`.
  - **Endpoints de Administración (`/api/admin/settings/telegram/*`)**: Gestión completa de credenciales, detección de chat, pruebas de conexión/temas/alertas, disparo manual de pulso y registro de webhook.
- **Calidad, CI/CD, Documentación y Seguridad**:
  - Extracción de estilos y renderizado HTML del snapshot en `telegram-snapshot.styles.ts` y `telegram-snapshot.renderer.ts` (cumpliendo regla `max-lines <= 400` y escape HTML con `escapeTelegramHtml`), y helpers dedicados en `telegram-formatting.helper.ts`.
  - Validación de `pnpm run lint` y `pnpm run build:prod` incorporada al pipeline `.github/workflows/deploy.yml`, sincronización de `docs/FOLDER_STRUCTURE.md`, limpieza de warnings ESLint no destructivos y eliminación del archivo residual `Untitled` del seguimiento de Git.

### Fixed
- **Alertas de Infraestructura OLT (`AnalyticsRepositoryPg.getInfrastructureAlerts`)**: Exclusión de registros con sector nulo o vacío para evitar falsas detecciones de corte masivo en reportes y snapshots.
- **Saturación de pool PostgreSQL y N+1 en bandeja (`list-conversations.use-case.ts`, `case.repository.pg.ts`, `pool.ts`)**: Carga en lote de casos activos y estado de automatización mediante `ANY($1::uuid[])` (`listByConversationIds`, `getAutomationStatesByCaseIds`) e índices `Map` para agentes y departamentos (eliminando consultas secuenciales N+1 por conversación) y ampliación de pool a `PG_POOL_MAX || 20` con `idleTimeoutMillis: 30000`.
- **Control de memoria en caché multimedia y limpieza SSE (`conversations.router.ts`, `realtime.router.ts`)**: Límite de memoria en `mediaMemoryCache` (máximo 64 entradas, 32 MB totales y 4 MB por archivo con expulsión FIFO) y limpieza idempotente de suscriptores SSE ante cierre de `req`/`res` o fallo de escritura.
- **Fallback automático a General para casos no clasificados (`general-department.helper.ts`, `department-routing.service.ts`, `department-resolver.service.ts`, `escalation.service.ts`, migración `0049_route_unclassified_to_general.sql`)**: Cualquier caso o escalación sin coincidencia de intención/flujo (`MAX_CLARIFY_ATTEMPTS_EXCEEDED`, `REQUEST_HUMAN` sin área, `UNSUPPORTED`, `EXTERNAL_SERVICE_ERROR`) cae automáticamente al departamento `general` como `GENERAL_INQUIRY` habilitando su cola y auto-asignación de agentes para evitar casos estancados en "Sin clasificar" con alarmas de SLA, más saneamiento SQL idempotente para registros existentes.
- **Visibilidad del motivo real de escalación (`list-conversations.use-case.ts`, `search-conversations.use-case.ts`, `conversations.router.ts`, `escalation.service.ts`)**: Exposición de `disabledReason` dentro de `activeCase` y preservación del motivo original (`AI_ERROR`, `MAX_CLARIFY_ATTEMPTS_EXCEEDED`, `EXTERNAL_SERVICE_ERROR`, `TIMEOUT`, `REQUEST_HUMAN`) cuando el caso se auto-asigna a un asesor humano.
- **Interpretación semántica y anti-bucle natural post-cierre para emojis, stickers y cortesías (`process-buffered-messages.use-case.ts`, `parse-whatsapp-webhook.ts`, `parse-zernio-webhook.ts`, `interpret-message.prompt.ts`, `compose-reply.prompt.ts`, `compose-customer-reply.use-case.ts`)**: Soporte completo de mensajes tipo `sticker` sin confundirlos con comprobantes ni cadenas vacías; eliminación de listas fijas de emojis y plantillas mecánicas repetitivas para que la IA interprete el propósito real del mensaje y redacte una única despedida cálida y natural contextualizada (`CLOSING_ACKNOWLEDGMENT`); silencio absoluto ante reacciones, stickers o agradecimientos repetidos cuando ya se envió el cierre previo.
- **Detección robusta de comprobantes de pago y circuit breaker anti-bucle (`process-buffered-messages.use-case.ts`)**: Reconocimiento resiliente de comprobantes cuando el cliente adjunta una imagen o documento y la intención o texto refiere al pago (incluso si el OCR falla o si el cliente hace referencia a un comprobante enviado en el historial reciente), extracción directa de cédula desde el texto del lote actual, y circuit breaker que escala a un asesor humano de cartera ante respuestas sin comprobante en lugar de repetir la plantilla en bucle infinito.
- **Resolución dinámica de métodos de pago vía RAG y promesas de pago (`billing-balance.workflow.ts`, `interpret-message.prompt.ts`, `intent-catalog.ts`)**: Eliminación definitiva de plantillas estáticas con números de cuenta bancaria quemados; integración directa con RAG para consulta documental actualizada y escalamiento seguro a Facturación (`UNANSWERED_PAYMENT_METHODS`) si no hay respuesta documental; nuevo intent `billing.payment_agreement` para solicitudes de prórroga/espera (ej. "ayúdeme para cancelar hasta el 15") derivando a agentes de cartera sin exigir fotos de comprobante; y conmutación dinámica de propósito (`resolvePurpose`) para no bloquear consultas de cuentas bancarias en flujos de consulta de saldo.
- **Limpieza de contador no leído y eventos en tiempo real al seleccionar conversaciones (`mark-conversation-as-read.use-case.ts`, `conversations.router.ts`, `conversation.repository.pg.ts`)**: Ejecución automática de `markAsRead` al abrir el detalle de mensajes en la bandeja, emisión del evento SSE `MESSAGE_STATUS_UPDATED` para sincronización visual instantánea en la barra lateral sin recargar página, y exclusión de mensajes de auditoría del sistema (`author = 'system'`) de los snippets de búsqueda.
- **Soporte de Mensajes Citados (Reply-To / Context) y Reenvíos (Forwarded) estilo WhatsApp (`0050_message_reply_context_and_forwarding.sql`, `parse-whatsapp-webhook.ts`, `parse-zernio-webhook.ts`, `message.repository.pg.ts`, `message.entity.ts`, `conversations.router.ts`, `process-buffered-messages.use-case.ts`)**: Extracción automática de `context.id` y `context.forwarded` desde los webhooks de Meta Cloud API y Zernio, persistencia en base de datos (`reply_to_external_id`, `reply_to_message_id`, `is_forwarded`) con resolución relacional del mensaje citado, entrega en `GET /api/conversations/:id/messages` con `replyTo: QuotedMessagePreview` e `isForwarded: boolean` para renderizado en la UI idéntico a WhatsApp, y enriquecimiento automático del prompt de IA (`[En respuesta a mensaje de...]: ...`) cuando el cliente cita fotos o mensajes previos con puntos u otras respuestas breves.
- **Soporte Completo de Envío y Recepción de Stickers de WhatsApp (`whatsapp-sender.port.ts`, `reply-as-human.use-case.ts`, `whatsapp-sender.http.ts`, `zernio-sender.http.ts`, `parse-whatsapp-webhook.ts`, `zernio-history-sync.worker.ts`)**:
  - *Contexto y Causa Raíz*: Cuando un cliente enviaba un sticker desde WhatsApp, la burbuja en la interfaz web aparecía completamente vacía (mostrando únicamente la hora "05:31 p.m."), debido a que `MessageMediaBody` filtraba el texto marcador `[sticker]` con `isMediaPlaceholder` retornando `null` al no tener un manejador para el tipo `sticker`. Asimismo, los asesores humanos no contaban con la opción de enviar stickers a los clientes.
  - *Solución en Backend*:
    1. Incorporación de `"sticker"` en `WhatsAppMediaType` en `whatsapp-sender.port.ts`.
    2. Actualización de `resolveWhatsAppMediaType` en `reply-as-human.use-case.ts` para resolver mensajes de tipo `sticker` y normalizar su cuerpo como `[sticker]` sin enviar `caption` (incompatible con la API de stickers de WhatsApp).
    3. Normalización automática de `mimeType: "image/webp"` y `filename: "sticker.webp"` en `parse-whatsapp-webhook.ts` y en `zernio-history-sync.worker.ts` para descarga proactiva permanente en almacenamiento local de medios.
    4. Adaptación de `WhatsAppSenderHttp` y `ZernioSenderHttp` para despacho de stickers a WhatsApp vía Meta Graph API (`image/webp`, tipo `sticker`) y Zernio (`attachmentType: "sticker"`).
  - *Solución en Frontend*:
    1. Inclusión de `sticker` en `MessageType` y `OutboundMediaKind` en el frontend, con regla de validación de hasta 500 KB y función de conversión transparente a WebP 512x512 (`convertImageToWebpSticker`).
    2. Integración de renderizado nativo de stickers en `MessageMediaBody.tsx`: visualización de imagen WebP con fondo transparente, dimensiones proporcionales (hasta 150px) y zoom al hover, con tarjeta amigable de respaldo si el medio no estuviese disponible.
    3. Estilización de burbujas de stickers sin fondo (`bg-transparent border-0 shadow-none`) en `ChatMessageItem.tsx`, reproduciendo fielmente la interfaz de WhatsApp Web.
    4. Adición de la opción *"Sticker"* en el menú de adjuntos de `ChatComposer.tsx` con icono de sticker y previsualización antes del envío.
- **Alertamiento y Gestión de Casos Humanos Sin Asignar en Telegram y Realtime (`case.repository.pg.ts`, `realtime-broadcaster.ts`, `check-system-alerts.use-case.ts`, `list-conversations.use-case.ts`, `search-conversations.use-case.ts`)**:
  - *Contexto y Causa Raíz*: Los casos escalados a atención humana o con bot desactivado sin agente asignado (`assigned_agent_id IS NULL`) acumulaban excesivo tiempo de espera en SLA porque `findUnattendedHumanCases` exigía `c.assigned_agent_id IS NOT NULL`, dejándolos invisibles al monitoreo. Además, el filtro de agente `userId: "unassigned"` fallaba por comparación de tipos, y la pestaña "En cola" en frontend mezclaba conversaciones que aún estaban siendo atendidas por la IA.
  - *Solución*:
    1. En `case.repository.pg.ts`, se ajustó la consulta para incluir tanto `HUMAN_ACTIVE` como `ESCALATED` sin agente asignado, ordenando por `(c.assigned_agent_id IS NULL) DESC, wait_minutes DESC`.
    2. En `check-system-alerts.use-case.ts`, se emite una alerta crítica de Telegram específica (`⚠️ Caso SIN ASIGNAR con demora excesiva`) enrutada al tema del departamento o gerencia con enlace directo para tomar el caso.
    3. Se implementó el evento en tiempo real `UNASSIGNED_SLA_BREACH` en `RealtimeBroadcaster`, notificando a los asesores del área y a todos los supervisores/admins.
    4. En `list-conversations.use-case.ts` y `search-conversations.use-case.ts`, se implementó soporte nativo para `filter.userId === "unassigned"` (`c.assigned_agent_id IS NULL`).
    5. En el frontend ([OperationalInbox.tsx](file:///D:/Proyectos/React/internal_sys_comunication_frontend/src/modules/conversations/ui/OperationalInbox.tsx) y [ChatHeader.tsx](file:///D:/Proyectos/React/internal_sys_comunication_frontend/src/modules/conversations/ui/ChatHeader.tsx)), se independizó la pestaña "En cola" para contar y filtrar únicamente casos que requieren atención humana (`!automationEnabled || status === 'HUMAN_ACTIVE' || status === 'ESCALATED'`) sin asesor asignado, se añadió alerta visual superior con botón de salto rápido a la cola, se agregó un banner destacado con botones de acción inmediata *"Atender yo"* (`claim()`) y *"Transferir / Delegar"*, y se unificó la etiqueta de cabecera a *"Atender yo"*.

## [0.2.14] - 2026-11-11

- **Eliminación de Falsos Positivos de Envío por Fallback Silencioso a Meta Cloud API (`container.ts`, `zernio-sender.http.ts`, `dynamic-whatsapp-sender.ts`)**:
  - *Contexto y Problema*:
    Cuando la API de Zernio rechazaba un mensaje (por ejemplo, por límite de tasa `429 Too Many Requests`), el sistema informaba internamente `"Zernio API rechazó el envío (ej. TEMPLATE_REQUIRED); entregando directamente vía Meta Cloud API..."`, devolviendo un estado HTTP `201 Created` (`"respuesta de agente enviada por whatsapp"`). En la interfaz de usuario el mensaje figuraba como exitosamente enviado al cliente con doble check. Sin embargo, en el entorno de producción la funcionalidad de Meta Cloud API se encuentra bloqueada / no enlazada a la línea real, por lo que el cliente final jamás recibía el mensaje de WhatsApp, generando un falso positivo operativo crítico.
  - *Causa Raíz*:
    1. En el composition root (`container.ts`), la instancia de `metaSender` se inyectaba incondicionalmente como `fallbackSender` dentro del constructor de `ZernioSenderHttp`.
    2. Ante cualquier fallo de Zernio (incluso saturación temporal `429 Rate Limit`), `ZernioSenderHttp` desviaba el tráfico de forma encubierta a la API Graph de Meta (`https://graph.facebook.com/v20.0/...`).
    3. Al existir credenciales de prueba en el entorno, Meta Cloud API respondía con un identificador de mensaje (`wamid`), haciendo creer al backend que el mensaje había salido con éxito.
  - *Resolución y Justificación*:
    1. En `container.ts`, se deshabilitó la inyección de `fallbackSender` en `ZernioSenderHttp` (`fallbackSender = undefined`), estableciendo a Zernio como la única fuente autoritativa de despacho configurada.
    2. En `zernio-sender.http.ts`, se protegió la ruta de Rate Limit: ante una respuesta `429`, el sistema aborta de inmediato y lanza un `EXTERNAL_SERVICE_ERROR` estructurado con la indicación de reintento, sin intentar ningún desvío a otros canales.
    3. En `dynamic-whatsapp-sender.ts`, se eliminó el fallback residual hacia Meta en el método `sendMedia`.
    4. Con esto, si Zernio no puede despachar un mensaje, el sistema propaga el fallo de inmediato al operador en el chat para que esté al tanto y reintente cuando expire la ventana de Rate Limit, erradicando los falsos positivos.

- **Traducción y Clarificación de Errores de Meta/WhatsApp Cloud API al Español (`meta-delivery-error.ts`, `zernio-webhook.router.ts`, `get-campaign.use-case.ts`, `process-campaign-batch.use-case.ts`)**:
  - *Contexto y Problema*:
    Al exportar los destinatarios fallidos en el modal de campañas o visualizarlos en pantalla, los mensajes de error aparecían en inglés crudo devuelto por la API de Meta (ej. `"In order to maintain a healthy ecosystem engagement, the message failed to be delivered. (Meta Error 131049)"`). Los operadores y administradores no comprendían con claridad la razón por la cual WhatsApp no entregó los mensajes ni qué acción tomar.
  - *Causa Raíz*:
    Los webhooks y respuestas de entrega de Zernio/Meta almacenaban directamente las cadenas en inglés provistas por los servidores de Cloud API sin traducción ni normalización orientada al negocio.
  - *Resolución y Justificación*:
    1. Se creó el módulo `meta-delivery-error.ts` que mapea y traduce los códigos oficiales de Meta Cloud API (`131049`, `131047`, `131026`, `131051`, `131056`, `132000`, `130429`, etc.) a descripciones amigables en español.
    2. En el caso del error `131049`, se explica con exactitud el motivo comercial: *"Límite de protección de Meta: Meta bloqueó la entrega para evitar saturar al destinatario con mensajes de marketing/campaña (Error Meta 131049)"*.
    3. `GetCampaignUseCase` aplica automáticamente la traducción sobre los destinatarios al consultar la campaña, garantizando que tanto los registros históricos como los nuevos muestren la causa en español.
    4. En el frontend, se incorporó la descarga directa en formato Microsoft Excel nativo (`.xlsx`) y CSV con columnas separadas (`Teléfono`, `Nombre`, `Motivo del Fallo`, `Fecha de Envío`) y textos en español.

- **Optimización de Desempeño en Consulta de Campañas y Eliminación del Cuello de Botella HTTP contra Zernio (`get-campaign.use-case.ts`, `container.ts`)**:
  - *Contexto y Problema*:
    Al acceder a la vista o métricas de una campaña desde el panel de administración (`GET /api/campaigns/:id`), las peticiones HTTP tardaban entre 68 y 73 segundos (`durationMs: 70300`), provocando bloqueos y timeouts en el frontend. Simultáneamente, la API de Zernio quedaba saturada con errores `429 Too Many Requests (currentCount: 61, limit: 60)`, impidiendo que los asesores humanos y el bot de IA pudieran despachar mensajes normales de WhatsApp en las conversaciones activas.
  - *Causa Raíz*:
    En `GetCampaignUseCase`, la consulta ejecutaba un bucle síncrono `for (const r of recipients)` invocando `checkMessageStatus(r.phone, r.externalId)` vía peticiones HTTP secuenciales a Zernio por cada destinatario con estado `SENT`. En campañas de 50 a 100 contactos, esto disparaba decenas de llamadas consecutivas en una sola solicitud web, consumiendo de forma instantánea la cuota por minuto de Zernio (límite: 60 peticiones/min) y reteniendo el hilo de ejecución durante más de un minuto.
  - *Resolución y Justificación*:
    1. Se eliminó la verificación síncrona por polling HTTP en `GetCampaignUseCase`.
    2. La arquitectura del sistema delega el seguimiento de entrega de mensajes a los Webhooks asíncronos (`message.delivered`, `message.failed` procesados en `zernio-webhook.router.ts`), los cuales ya persisten los cambios directamente en la base de datos sin llamadas de salida activas.
    3. Gracias a este cambio, el tiempo de respuesta del endpoint `GET /api/campaigns/:id` pasó de 70.000 ms a menos de 10 ms, eliminando por completo los bloqueos por Rate Limit 429 para toda la empresa.

- **Cálculo Preciso del Avance de Campaña ante Destinatarios Fallidos (`list-campaigns.use-case.ts`, `get-campaign.use-case.ts`)**:
  - *Contexto y Problema*:
    En campañas donde varios contactos fallaban (por ejemplo, debido a políticas de Meta como el error `131049 - Marketing Frequency Capping`), la tabla general de campañas mostraba un avance inconsistente de `1 / 4 (25%)` a pesar de que el estado de la campaña figuraba como `TERMINADO` y la totalidad de los 4 contactos habían sido procesados.
  - *Causa Raíz*:
    El cálculo de progreso en `ListCampaignsUseCase` y `GetCampaignUseCase` utilizaba la fórmula `(sentCount / totalRecipients) * 100`. Al completarse 1 envío exitoso y 3 fallidos, `sentCount` tenía valor 1, reflejando erróneamente un 25% de progreso en una campaña ya finalizada.
  - *Resolución y Justificación*:
    Se modificó la fórmula para basarse en el total de destinatarios procesados: `progress = Math.min(100, Math.round(((sentCount + failedCount) / totalRecipients) * 100))`. De este modo, la tabla y los modales muestran correctamente `4 / 4 (100%) TERMINADO`, mientras que el desglose interno detalla los enviados y fallidos con su causa exacta.

- **Enrutamiento de Campañas a la Bandeja de "Cerrados" y Prevención de Inundación de la Bandeja de "Abiertos" (`process-campaign-batch.use-case.ts`, `container.ts`, `campaign-use-cases.test.ts`)**:
  - *Contexto y Problema*:
    Tras despachar una campaña masiva, todas las conversaciones creadas se volcaban automáticamente a la "Bandeja de abiertos" de los asesores, llenando la bandeja operativa con chats donde el cliente aún no había respondido nada.
  - *Causa Raíz*:
    `ProcessCampaignBatchUseCase` enviaba el mensaje a través de WhatsApp pero no administraba la entidad `conversation` en la base de datos local. Al recibir Zernio el mensaje saliente, el webhook devolvía un eco que invocaba `findOrCreateByWaPhone`, creando la conversación con el valor por defecto de PostgreSQL (`status = 'open'`) y omitiendo la configuración de comportamiento de la campaña (`chatRouting.initialStatus = 'CLOSED'`).
  - *Resolución y Justificación*:
    1. Se inyectaron `conversationRepo` y `messageRepo` en `ProcessCampaignBatchUseCase`.
    2. Al enviar cada mensaje del lote, el caso de uso registra de inmediato la conversación y persiste el mensaje saliente con su `externalId`.
    3. Se aplica el estado definido en `chatRouting.initialStatus`: si la campaña está configurada como cerrada (`initialStatus: "CLOSED"`), la conversación se establece inmediatamente en `status: "closed"`, manteniéndola en la bandeja de Cerrados.
    4. Al registrarse previamente el mensaje con su `externalId`, el webhook de eco saliente de Zernio es reconocido como mensaje local existente (`findRecentOutbound`), evitando que se reabra indebidamente.
    5. Si el cliente contesta en WhatsApp con una consulta real, `ReceiveInboundMessageUseCase` detecta el mensaje entrante, lo reabre automáticamente a `status: "open"` y la IA (Gemini) toma el caso con el historial del mensaje de la campaña para clasificarlo y atenderlo. Si el cliente responde únicamente una cortesía ("gracias", "ok"), permanece en `closed`.

## [0.2.13] - 2026-11-09

- **Drenado Reactivo de Cola Departamental al Pasar Casos a "En Espera" (`ScheduleCaseUseCase`, `container.ts`, `schedule-and-close-reasons.test.ts`)**:
  - *Contexto y Problema*:
    Cuando un asesor agendaba o pasaba un caso a estado "En espera" (`ScheduleCaseUseCase`), el caso cambiaba a `WAITING_USER` y la conversación pasaba a `pending`. A nivel de cálculo de concurrencia (`countActiveCasesByAgent`), el sistema mide únicamente casos en `status = 'HUMAN_ACTIVE'`, por lo que en base de datos el asesor liberaba de inmediato 1 cupo disponible. Sin embargo, `ScheduleCaseUseCase` no invocaba a `DrainDepartmentQueueService`, provocando que la cola de espera del departamento no se drenara de forma reactiva y el siguiente cliente permaneciera encolado hasta que ocurriera otro evento externo (cierre de otro caso, cambio manual de disponibilidad o reconexión SSE).
  - *Resolución*:
    1. Se inyectó `drainQueue?: DrainDepartmentQueueService` en `ScheduleCaseUseCase`.
    2. Tras persistir la transición a `WAITING_USER` y registrar la auditoría, se invoca reactivamente `drainQueue.drainQueueForDepartment(case.departmentId)` (o `drainQueueForAgent(agentUserId)` como alternativa si el caso no tiene área asignada).
    3. Se cableó la instancia `drainDepartmentQueue` en `container.ts` y se añadieron pruebas unitarias en `test/cases/use-cases/schedule-and-close-reasons.test.ts`.

- **Corrección de Enrutamiento Departamental, Fallback Ciego a Facturación y Clasificación de Soporte/Ubicación (`department-resolver.service.ts`, `department-routing.service.ts`, `interpret-message.prompt.ts`, `intent-catalog.ts`, `resolve-reply-template.ts`, `process-buffered-messages.use-case.ts`)**:
  - *Contexto y Problema*:
    1. **Contaminación de Facturación**: Casos con saludos, consultas generales o intenciones no clasificadas aparecían asignados al departamento de Facturación, a pesar de que los clientes no mencionaban facturas, deudas ni pagos.
    2. **Desvío Erróneo a Ventas**: Clientes que enviaban una ubicación GPS aislada eran clasificados automáticamente como `sales.new_contract`, derivándose a Ventas. Cuando el cliente luego pedía soporte técnico (ej. *"Me pueden ayudar cambiando la clave x favor"*), el caso ya estaba atrapado en Ventas con el bot silenciado.
  - *Causas Raíz*:
    1. En `DepartmentResolverService` (línea 57) y `DepartmentRoutingService` (línea 162), cuando un tipo de flujo o intención no coincidía con ningún slug de departamento, existía un fallback ciego: `return activeDepts[0]!.id;`. En la base de datos, el primer departamento activo era Facturación (`billing`), provocando que cualquier caso sin departamento asignado se volcara indebidamente a Facturación.
    2. En `interpret-message.prompt.ts`, no existía regla para mensajes que contenían únicamente una ubicación GPS sin caso activo de ventas o traslado, llevando a que la IA asumiera contratación nueva (`sales.new_contract`) y activara la verificación de cobertura KML.
    3. No existía mención explícita de solicitudes técnicas de router (cambio de clave Wi-Fi, contraseña, SSID, configuración) en el catálogo ni en el prompt de interpretación, por lo que solicitudes como *"cambiando la clave x favor"* no tenían una ruta clara a `support.internet`.
  - *Resolución*:
    1. **Eliminación del Fallback Ciego**: En `department-resolver.service.ts` y `department-routing.service.ts`, se eliminó `return activeDepts[0]!.id;`. Si no hay coincidencia válida de departamento, se retorna `null` para que el caso quede en el pool general de triage (`department_id: null`) y sea supervisado por administradores/managers en lugar de saturar Facturación.
    2. **Ubicaciones GPS Aisladas Clarificadas**: Si un cliente envía una ubicación GPS o coordenadas numéricas sin caso previo ni texto, el sistema no asume Ventas ni traslado; clasifica como `UNCLEAR` y solicita aclaración amigable: *"Recibimos tu ubicación 📍. ¿Podrías indicarnos en qué te podemos colaborar hoy? (Por ejemplo: consultar cobertura para contratar un servicio nuevo, solicitar soporte técnico o realizar el traslado de tu domicilio)"*.
    3. **Ruta Explícita de Soporte de Router y Clave Wi-Fi**: Se incorporó en `intent-catalog.ts` y en `interpret-message.prompt.ts` que solicitudes de cambio de clave Wi-Fi, reseteo o configuración de router pertenecen indefectiblemente a `support.internet` (Soporte Técnico).



- **Aislamiento Departamental y Mitigación de Alertas Sonoras Indiscriminadas en Tiempo Real (`realtime-broadcaster.ts`, `receive-inbound-message.use-case.ts`, frontend `use-realtime.tsx`, `notifications.state.ts`, `realtime-event.ts`, `AppShell.tsx`)**:
  - *Contexto y Problema*:
    1. Asesores con rol `agent` escuchaban notificaciones sonoras (`playNotificationSound`) y recibían alertas de escritorio en el navegador para mensajes entrantes de toda la empresa de forma indiscriminada, como si tuvieran rol de supervisión global (`admin` o `manager`).
    2. Mensajes rutinarios intercambiados entre clientes y el bot de IA producían un sonido constante en las terminales de todos los asesores, generando fatiga acústica (*alarm fatigue*).
    3. Los recordatorios de casos agendados (`CASE_SCHEDULED_REMINDER`) también se transmitían a todos los agentes sin filtrar por asesor asignado ni por departamento.
  - *Causa Raíz*:
    1. En `realtime-broadcaster.ts`, `shouldDeliver` utilizaba visibilidad compartida sin filtros para `MESSAGE_RECEIVED` y `CASE_SCHEDULED_REMINDER`, enviando cada evento a todos los suscriptores conectados.
    2. El evento `MESSAGE_RECEIVED` carecía de metadatos de caso (`departmentId`, `assignedAgentId`, `isHumanActive`).
    3. En el frontend, `use-realtime.tsx` ejecutaba `playNotificationSound()` incondicionalmente ante cualquier `MESSAGE_RECEIVED` si el chat no estaba activo en pantalla, sin verificar si el mensaje pertenecía a un flujo de bot o a otro asesor.
  - *Resolución*:
    1. **Enriquecimiento del Evento en Backend**: Se incluyeron `departmentId`, `assignedAgentId` e `isHumanActive` en el payload de `MESSAGE_RECEIVED` generado en `receive-inbound-message.use-case.ts` (inyectando `caseRepo` en `container.ts`).
    2. **Filtrado Estricto en Broadcaster**: En `realtime-broadcaster.ts`, para roles `agent`:
       - `MESSAGE_RECEIVED` solo se entrega si el caso está asignado al agente (`assignedAgentId === sub.userId`) o pertenece a su departamento (`sub.departmentIds.has(departmentId)`).
       - `CASE_SCHEDULED_REMINDER` solo se entrega al agente asignado o a miembros del departamento correspondiente.
       - Roles `admin` y `manager` retienen visibilidad completa de supervisión.
    3. **Filtrado Inteligente de Alertas en Frontend**: En `use-realtime.tsx`, `playNotificationSound()` y `sendDesktopNotification()` se reservan estrictamente para eventos humanos accionables:
       - Silencio absoluto para mensajes rutinarios de bot (`!isHumanActive`).
       - Silencio si el caso está asignado a otro asesor específico.
       - Sonido y alerta únicamente si el caso está asignado al usuario actual, o si es un caso humano en espera en la cola de su área, o para supervisores (`manager`/`admin`).
       - En `notifications.state.ts`, se ajustó `isMine` para asociar recordatorios únicamente al agente responsable.


- **Análisis Contextual Continuo y Manejo Humano de Mensajes Post-Cierre sin Plantillas Genéricas (`process-buffered-messages.use-case.ts`, `general-inquiry.workflow.ts`, `interpret-message.prompt.ts`, `ai-provider.port.ts`, `interpretation.port.ts`, `ai-interpretation.adapter.ts`, `general-inquiry.context.ts`)**:
  - *Contexto y Problema*:
    1. Si un cliente escribía minutos u horas después de haberse cerrado un caso para agradecer o confirmar que su servicio se restableció (ej: *"muchas gracias, ya me sirvió el internet"*, *"ya quedó bien amigo"*, *"ya valió el internet gracias"*, *"Dios le pague"*), el sistema abría un caso nuevo huérfano en `GENERAL_INQUIRY` o enviaba la plantilla genérica de aclaración (`CLARIFY`), confundiendo al cliente y reabriendo casos cerrados.
    2. Si el cliente escribía con dudas de seguimiento sobre el caso que se acababa de cerrar (ej: *"¿y qué hago si vuelve a fallar la luz roja?"*, *"¿en cuánto tiempo se refleja mi pago?"*), o si enviaba un saludo como *"Hola buenas tardes"*, el bot lo trataba como un cliente nuevo desconocido, enviándole la plantilla genérica de bienvenida comercial (*"Puedes consultarnos sobre nuestros planes de internet, ubicación de oficinas..."*).
  - *Resolución*:
    1. **Inyección de `previousCompletedCase` e Historial Ampliado (`limit: 20`)**: Al interpretar mensajes de conversaciones sin caso activo, se alimenta a la IA con el contexto estructurado del caso resuelto recientemente (tipo de workflow, diagnóstico previo, notas de resolución y minutos transcurridos) junto con los últimos 10 mensajes reales de la conversación.
    2. **Agradecimientos y Confirmación de Servicio sin Reaperturas Innecesarias ni Código Quemado**:
       - *Comprensión 100% Semántica*: Se eliminaron expresiones regulares o diccionarios estáticos de palabras en código. La IA (a través del prompt enriquecido en `interpret-message.prompt.ts`) analiza semánticamente el propósito y contexto del mensaje, identificando modismos locales ecuatorianos (*"ya valió el internet"*, *"ya quedó bien amigo"*, *"Dios le pague"*, *"ya prendió verde"*) y confirmaciones de satisfacción.
       - *Redacción Dinámica con `composeReply`*: En lugar de cadenas estáticas fijas, el use-case invoca `composeReply.execute(...)` con el texto real del cliente y la pista de plantilla, generando una respuesta natural, empática y personalizada que reconoce el éxito de la atención previa sin abrir casos nuevos ni alterar el estado resuelto.
    3. **Saludo de Cliente Recurrente vs. Desconocido**: En `general-inquiry.workflow.ts`, si el cliente saluda en una conversación con antecedentes recientes, se saluda reconociendo su retorno (*"Qué gusto saludarte de nuevo. Cuéntanos, ¿en qué te podemos colaborar hoy o tienes alguna consulta sobre tu servicio?"*), eliminando permanentemente el menú comercial genérico a clientes con atención previa.
    4. **Detección Contextual de Consultas de Seguimiento**: En `interpret-message.prompt.ts`, las preguntas posteriores al cierre se contextualizan con el caso previo, evitando falsos positivos de saludos y asignando la intención correcta de soporte o facturación.

- **Cierre y Cancelación Robusta de Casos en Estado `NEW` (`complete-case.use-case.ts`, `cancel-case.use-case.ts`, `case.entity.ts`, `process-buffered-messages.use-case.ts`, frontend `case.ts`)**:
  - *Contexto y Problema*: Al intentar cerrar o completar un caso que acababa de crearse o reabrirse (por ejemplo, minutos u horas después de un caso anterior resuelto), los agentes recibían el error de negocio `No se puede completar un caso en estado NEW`.
  - *Causas Raíz*:
    1. En `CompleteCaseUseCase`, la lista `COMPLETABLE: CaseStatus[]` permitía únicamente `["ACTIVE", "WAITING_USER", "HUMAN_ACTIVE", "ESCALATED", "PAUSED"]`, omitiendo `NEW`. Por ende, cualquier caso recién instanciado o en espera inicial era imposible de cerrar por los agentes.
    2. En `CancelCaseUseCase`, la lista `CANCELLABLE_STATUSES` tampoco admitía `NEW`.
    3. En `case.entity.ts`, `ACTIVATABLE_CASE_STATUSES` no incluía `NEW`, impidiendo liberar adecuadamente `active_case_id` en la conversación al cancelar un caso en estado nuevo.
    4. En `process-buffered-messages.use-case.ts`, en la rama de `billing.record_payment` sin comprobante visual (`!canAutoRecord && !visualReceipt`), el bot solicitaba la foto del comprobante al cliente pero dejaba el caso en `status: "NEW"`, quedando varado en ese estado como `active_case_id`.
  - *Resolución*:
    1. Se añadió `NEW` a `COMPLETABLE` en `complete-case.use-case.ts` y a `CANCELLABLE_STATUSES` en `cancel-case.use-case.ts` (y en el frontend `case.ts`).
    2. Se actualizó `ACTIVATABLE_CASE_STATUSES` en `case.entity.ts` para reconocer `NEW`.
    3. En `process-buffered-messages.use-case.ts`, cuando se solicita la foto del comprobante al cliente, el caso transiciona limpiamente a `status: "WAITING_USER"` con `currentState: "WAITING_USER_RECEIPT"` y registra el evento `WAITING_USER`.
    4. Se agregaron tests unitarios en `complete-case-authorization.test.ts`, `cancel-case.use-case.test.ts` y `process-buffered-messages.use-case.test.ts` verificando la finalización, cancelación y transición correcta.

- **Jerarquía de Confianza Activa y Filtrado de Contratos Inactivos (`contract-status-filter.helper.ts`, `support-internet.workflow.ts`, `billing-balance.workflow.ts`, `home-relocation.workflow.ts`, `resolve-reply-template.ts`, `find-cliend-contract.json`)**:
  - *Contexto y Problema*: Al consultar contratos históricos por cédula en el ISP/Google Sheets (`VALIDATE_CLIENT`), el sistema recibía contratos en estados `ANULADO`, `RETIRADO`, `RECHAZADO` o `INACTIVO`. Al detectar más de un contrato, el motor obligaba a desambiguar (`WAITING_USER_DISAMBIGUATE`) presentando contratos dados de baja en los botones interactivos de WhatsApp. Esto generaba confusión y alarma en clientes que creían que se les seguía cobrando por servicios cancelados años atrás, además de forzar pasos de desambiguación innecesarios a clientes que en realidad solo contaban con un único servicio activo.
  - *Resolución*:
    1. **Módulo Especializado de Filtrado y Clasificación (`contract-status-filter.helper.ts`)**:
       - Discriminación de estados estrictamente activos (`ACTIVO`, `ACTIVE`), suspendidos por mora (`CORTADO`, `SUSPENDIDO`) e inactivos (`ANULADO`, `RETIRADO`, `RECHAZADO`, `INACTIVO`, `CANCELADO`, `BAJA`).
       - *Nivel 1 de Confianza*: Si el cliente tiene contratos estrictamente activos, se descartan automáticamente todos los anulados/retirados. Si solo queda un contrato activo, se selecciona de inmediato omitiendo la desambiguación. Si quedan varios activos, se desambigua únicamente entre los activos.
       - *Nivel 2 de Confianza*: Si no hay activos pero sí servicios cortados/suspendidos, se priorizan para permitir la consulta de deudas y reconexión.
       - *Nivel 3 (Inactividad Total)*: Si todos los contratos figuran como anulados o retirados, se marca `allContractsInactive: true` y se escala con mensaje pedagógico: *"Identificamos tu número de cédula, pero tus contratos anteriores figuran como retirados o anulados y actualmente no registras un servicio de internet activo..."*.
    2. **Propagación en Workflows (`support-internet.workflow.ts`, `billing-balance.workflow.ts`, `home-relocation.workflow.ts`, `sync-case-data.use-case.ts`, `sync-customer-isp.use-case.ts`)**:
       - Integración del helper para seleccionar siempre el contrato activo prioritario y registrar su estado real en Postgres sin forzar valores `"active"` ficticios.
    3. **Ajuste en Integración de n8n (`find-cliend-contract.json`)**:
       - Filtrado y priorización activa en el nodo de formato antes de emitir los contratos hacia la API.

- **Desambiguación Interactiva Robusta de Multi-Contratos con Coincidencia de Caracteres y Call-to-Action Explícito (`contract-disambiguation.helper.ts`, `resolve-reply-template.ts`, `support-internet.workflow.ts`, `advance-case.use-case.ts`, `interpret-message.prompt.ts`)**:
  - *Contexto y Problema*:
    1. Cuando un cliente cuenta con más de un contrato asociado a su cédula, el sistema presentaba la lista interactiva (`WAITING_USER_DISAMBIGUATE`), pero la desambiguación solo aceptaba números ordinales ("1", "2") o códigos de contrato exactos.
    2. Si el cliente respondía con texto libre describiendo el lugar o sector (ej: *"el de Pomasqui"*, *"el que está en Pomasquí"*, *"el de Carcelén"*, *"la de mi casa"*, *"el de la oficina"*), o cometía erratas menores (*"pomasqi"*, *"carceln"*, *"manuel cordoba"*, *"casita"*), las comparaciones rígidas tipo base de datos fallaban y producían confusiones.
    3. Los mensajes de botones o lista no indicaban de forma totalmente explícita al usuario la instrucción de presionar el botón de su contrato o seleccionarlo de la lista.
    4. Si el cliente escribía su número de contrato (ej: `10542`), `advance-case` interpretaba erróneamente el número como una opción ordinal (`selectedOption: 10542 > length`), fallando la coincidencia, o el matcher de cédula lo confundía con un reingreso de cédula de 9 a 13 dígitos.
  - *Resolución*:
    1. **Instrucción Explícita en Botones y Listas (`resolve-reply-template.ts`)**:
       - Para 2 contratos: *"Por favor presiona el botón del contrato que presenta el inconveniente a continuación (o responde con el número 1, 2... o selecciónalo indicando el sector o dirección):"*.
       - Para > 2 contratos: *"Por favor presiona 'Ver opciones' y selecciona el contrato de la lista a continuación (o responde con el número 1, 2... o selecciónalo indicando el sector o dirección):"*.
    2. **Motor de Coincidencia de Caracteres (`contract-disambiguation.helper.ts`)**:
       - Se implementó análisis de similitud morfológica y fonética combinando **distancia de Levenshtein** y **coeficiente de Dice sobre bigramas de caracteres**.
       - Tolerancia anti-rigidez ante erratas fonéticas, transposiciones de letras y variaciones de diminutivos (*"pomasqi"*, *"carceln"*, *"manuel cordoba"*, *"casita"*, *"oficna"*).
       - Ponderación de coincidencia que exige un margen de ventaja claro del ganador sobre el segundo puesto para evitar selecciones dudosas o forzadas.
    3. **Pre-resolución en [`advance-case.use-case.ts`](file:///d:/Proyectos/Node/internal_sys_comunication_backend/src/core/modules/cases/application/use-cases/advance-case.use-case.ts)**:
       - Resuelve el contrato antes de evaluar campos faltantes del `WaitingStep`, inyectando `selectedOption` y `contractId` para evitar quemar intentos del cliente.
    4. **Ampliación de contrato en [`support-internet.workflow.ts`](file:///d:/Proyectos/Node/internal_sys_comunication_backend/src/core/modules/cases/application/engine/definitions/support-internet.workflow.ts)**:
       - Se sumaron `contractId`, `sector`, `location` y `answer` a `requireAny`, y `disambiguateContract` delega al helper modular.

- **Reintentos Automáticos con Backoff Exponencial en Campañas Masivas (`process-campaign-batch.use-case.ts`, `campaign.repository.pg.ts`, `0048_campaign_recipient_retry_backoff.sql`)**:
  - *Contexto y Problema*: Al procesar lotes de destinatarios en campañas masivas, cualquier error temporal en el proveedor de WhatsApp (Meta API error 429 por saturación de QPS, caídas 5xx, timeouts o microcortes de red) marcaba de inmediato al destinatario como `FAILED` e incrementaba el contador de fallidos de la campaña. Los clientes con fallos transitorios quedaban permanentemente sin recibir la notificación.
  - *Resolución*:
    1. Se introdujo discriminación de errores transitorios (`isTransientCampaignError`) vs permanentes/fatales (número inválido, plantilla inexistente).
    2. Política de reintentos con backoff exponencial y jitter (`calculateCampaignBackoffMs`) de hasta 3 intentos (`MAX_RECIPIENT_RETRIES = 3`).
    3. Los destinatarios con fallos transitorios se mantienen en estado `PENDING` con fecha futura `next_retry_at` y mensaje de reintento.
    4. La consulta de lotes pendientes `findPendingBatch` filtra por `(next_retry_at IS NULL OR next_retry_at <= NOW())`, permitiendo que el worker reintente los mensajes en el momento exacto sin bloquear el resto del lote.
    5. Si se agotan los 3 reintentos o el error es fatal, el destinatario pasa a `FAILED` y se incrementa el contador de fallidos.

- **Desacople Total de Plantillas Salientes Manuales (`conversations.router.ts`)**:
  - *Contexto y Causa Raíz*: Al enviar una plantilla desde la UI mediante `POST /api/conversations/:id/template` a un chat sin caso activo, el endpoint forzaba la creación de un caso en estado `HUMAN_ACTIVE` asignado al agente que despachó la plantilla (`setAssignedAgent(agent.id)`) e insertaba el mensaje con `agentId: agent.id`. Cuando el cliente respondía horas después (por ejemplo pidiendo su saldo), `ProcessBufferedMessagesUseCase` detectaba que la conversación tenía un caso `HUMAN_ACTIVE` asignado y silenciaba la IA de forma fulminante (`return;`), dejando al cliente en espera sin respuesta por horas mientras la UI indicaba erróneamente que la IA estaba activa.
  - *Resolución*: Se eliminó la creación forzada de casos `HUMAN_ACTIVE` en el envío de plantillas. Las plantillas salientes se registran con `agentId: null` y `caption: template:<name>`, identificándolas como notificaciones salientes desacopladas de atención humana exclusiva. Cuando el cliente responde, la IA retoma inmediatamente el control del caso.

- **Desacople de Campañas/Plantillas, Desbloqueo Inmediato de IA y Reutilización de Identidad (`process-buffered-messages.use-case.ts`, `interpret-message.prompt.ts`, `general-inquiry.workflow.ts`, `conversation-identity.service.ts`, `billing-balance.workflow.ts`, `support-internet.workflow.ts`, `home-relocation.workflow.ts`)**:
  - *Contexto y Problema*:
    1. Al enviarse una campaña masiva o plantilla de cobro, los mensajes salientes automáticos tenían `author: "agent"` sin `agentId`. La condición de guardia `agentStartedRecently` asumía erróneamente que un humano había intervenido y silenciaba la IA por 24 horas completas para todos los destinatarios que respondían.
    2. Cuando un agente humano cerraba o resolvía un caso (como Aracely Novillo), si el cliente enviaba un comprobante u otra consulta horas más tarde, el bot seguía silenciado por la ventana de 24 horas y el comprobante quedaba sin atención ni asignación.
    3. En cada nuevo flujo o consulta (Facturación, Soporte, Traslado), el sistema volvía a solicitar el número de cédula al cliente a pesar de que ya existía en la base de datos o en casos previos de la conversación.
    4. Cuando el cliente respondía con cortesía, conformidad o cierre post-atención (ej: *"Ok"*, *"Gracias"*), el NLU asociaba el mensaje al último tema tocado y reiniciaba la consulta de saldo (`billing.balance`), repitiendo mecánicamente *"Revisé tu cuenta..."*.
  - *Resolución*:
    1. **Desacople estricto de campañas**: `humanIntervenedRecently` solo se activa cuando el mensaje fue enviado por un asesor humano real (`Boolean(lastPrior.agentId)`) y pertenece a un caso activo no terminal. Las plantillas y campañas automáticas permiten a la IA atender inmediatamente la respuesta del cliente.
    2. **Retoma inmediata de la IA**: Si el caso anterior ya está resuelto (`COMPLETED` o `RESOLVED`), la IA asume de inmediato los nuevos mensajes entrantes (incluyendo la clasificación de comprobantes de pago hacia cartera).
    3. **Persistencia y Reutilización de Cédula en Cascada**:
       - Nuevo método `tryGetCustomerIdentity(conversationId)` en `ConversationIdentityPort` y `ConversationIdentityService` para recuperar la cédula asociada al cliente o su teléfono.
       - En `process-buffered-messages.use-case.ts`, `BILLING_BALANCE`, `SUPPORT_INTERNET` y `HOME_RELOCATION`, si la cédula ya es conocida, se reutiliza automáticamente sin volver a pedirla al usuario.
    4. **Razonamiento Semántico en NLU (Sin regex rígidos)**:
       - Se eliminaron las listas de términos quemados en código.
       - En `interpret-message.prompt.ts`, se instruyó al LLM a discriminar pragmáticamente si el nuevo mensaje expresa conformidad o cierre post-atención. En tal caso, emite `isClosing: true`, `isThankYou: true`, y `GENERAL_INQUIRY` responde amablemente preguntando si requiere asistencia adicional o despidiéndose, concluyendo el caso limpiamente sin bucles.
- **Enriquecimiento de Previsualizaciones Multimedia en Conversaciones (`list-conversations.use-case.ts`, `search-conversations.use-case.ts`)**:
  - Se incluyeron los metadatos `type`, `caption` y `filename` en el DTO `lastMessagePreview` para renderizar etiquetas humanas amigables estilo WhatsApp (📷 Foto, 🎵 Audio, 🎥 Video, etc.).

- **Contexto de cliente en eventos SSE de escalamiento y asignación (`realtime-broadcaster.ts`, `escalation.service.ts`, `assign-case.use-case.ts`, `claim-case.use-case.ts`)**:
  - Se incluyeron los campos `customerName` y `customerPhone` en los eventos `CASE_ESCALATED` y `HUMAN_ASSIGNED` para que las notificaciones a los asesores muestren nombre y teléfono legible en lugar de truncar UUIDs internos.

## [0.2.11] - 2026-11-06

- **Optimización de Big O y Alta Eficiencia en Consultas de Calidad (`quality-review.repository.pg.ts`, `0047_quality_performance_indexes.sql`)**:
  - *Contexto y Problema*:
    - La carga inicial y cambio de filtros en Supervisión de Calidad (`/calidad`) demoraba entre 7 y 10 segundos para rangos mensuales (30 días).
    - Los endpoints `GET /api/quality/agents` y `GET /api/quality/reviews` saturaban la CPU de PostgreSQL con escaneos secuenciales y altos consumos de memoria de ordenamiento.
  - *Causa Raíz*:
    1. **Producto cartesiano ($O(C^2)$) en `getAgentStats`**: Se ejecutaba un `LEFT JOIN` simultáneo entre `completed_cases cc` y `first_reply fr` a nivel de `assigned_agent_id` sin pre-agrupar. Para un asesor con 100 casos en el mes, PostgreSQL generaba $100 \times 100 = 10.000$ tuplas intermedias en memoria antes del `GROUP BY`.
    2. **Escaneos secuenciales sobre la tabla `message` ($O(C \cdot M)$)**: Las subconsultas de `closed_with_agent` y `first_reply` utilizaban la condición `WHERE (m.case_id = c.id OR (m.conversation_id = c.conversation_id AND m.agent_id = c.assigned_agent_id))` sin índice en `message.case_id`. PostgreSQL se veía forzado a escanear la tabla `message` repetidamente para cada caso cerrado.
    3. **Join prematuro en `listReviews`**: Se ejecutaban `LEFT JOIN conversation`, `LEFT JOIN customer` y un `LEFT JOIN LATERAL` sobre `quality_finding` para todas las filas candidatas antes de descartar duplicados con `DISTINCT ON (qr.case_id, qr.agent_id)`.
  - *Resolución*:
    1. **Migración `0047_quality_performance_indexes.sql`**:
       - `idx_case_assigned_status_updated`: Índice compuesto en `"case" (assigned_agent_id, status, updated_at)`.
       - `idx_message_case_author`: Índice condicional en `message (case_id, author) WHERE case_id IS NOT NULL` para búsquedas en tiempo $O(\log M)$.
       - `idx_message_conv_agent_author`: Índice en `message (conversation_id, agent_id, author)`.
       - `idx_quality_review_agent_created`: Índice en `quality_review (agent_id, created_at, status, cordiality_score)` para agregación de semáforo.
       - `idx_quality_review_distinct_case_agent`: Índice compuesto en `quality_review (case_id, agent_id, created_at DESC)` que permite a PostgreSQL resolver el `DISTINCT ON` directamente por índice sin volcar a `work_mem`.
       - `idx_quality_finding_review_severity`: Índice Index-Only Scan en `quality_finding (review_id, severity)`.
    2. **Reescritura de `getAgentStats`**:
       - Cada CTE (`completed_cases`, `closed_with_agent`, `review_status`, `first_reply`) pre-agrupa sus métricas para emitir estrictamente 1 fila por asesor (`agent_id`).
       - Se desacopló la condición `OR` en dos expresiones `EXISTS` cortocircuitadas y un `COALESCE` de subconsultas indexadas.
       - El `SELECT` principal une las CTEs 1 a 1 sobre `agent a` en complejidad $O(A)$ lineal según el número de asesores activos, eliminando por completo el producto cartesiano y el `GROUP BY` externo.
    3. **Reescritura de `listReviews`**:
       - Se aisló la deduplicación en la CTE `distinct_reviews` apoyada en el nuevo índice B-tree.
       - Los joins con `conversation`, `customer` y el conteo LATERAL de `quality_finding` se aplican únicamente sobre el subconjunto final deduplicado, ordenado de forma nativa por `dr.created_at DESC`.

## [0.2.10] - 2026-11-06

- **Fix PostgreSQL Relation Name for Escalation Queries (`escalation.repository.pg.ts`)**:
  - *Context & Problem*:
    - Navigating to the **Mesa de Triaje y Rescate SLA** in the frontend triggered an immediate red toast error: `"Error interno inesperado"`.
    - The desk showed 0 cases in queue, 0 min wait time, and empty SLA metrics despite pending escalated cases existing in the database.
    - Triggering **⚡ Auto-distribuir cola** (`POST /api/escalations/drain`) was also prone to fail when querying pending cases with row locks.
  - *Root Cause Analysis*:
    - In PostgreSQL, the cases table is named `"case"` (quoted because `CASE` is a reserved SQL keyword defined in `migrations/0001_init.sql`).
    - The recent client enrichment and queue locking queries in `EscalationRepositoryPg` (`findById`, `findByCaseId`, `list`, and `findNextPendingForDepartment`) introduced joins targeting `cases c ON c.id = e.case_id`.
    - Executing `GET /api/escalations` caused PostgreSQL to throw error `relation "cases" does not exist`, which was caught by `error-handler.middleware.ts` as an unhandled database error and returned as HTTP 500 (`{ error: { type: "EXTERNAL_SERVICE_ERROR", message: "Error interno inesperado" } }`).
  - *Resolution & Justification*:
    1. Corrected all 4 queries in `EscalationRepositoryPg`:
       - `findById`: `LEFT JOIN cases c` → `LEFT JOIN "case" c`.
       - `findByCaseId`: `LEFT JOIN cases c` → `LEFT JOIN "case" c`.
       - `list`: `LEFT JOIN cases c` → `LEFT JOIN "case" c`.
       - `findNextPendingForDepartment`: `JOIN cases c` → `JOIN "case" c`.
    2. Restores proper population of enriched metadata (`conversationId`, `customerName`, `customerPhone`) for every escalation item without breaking runtime table resolution in PostgreSQL.
    3. Validated end-to-end with the full test suite (513 tests passing) and TypeScript compilation.

## [0.2.9] - 2026-11-05

- **Automatic Queue Drain Dispatch Endpoint (`escalations.router.ts`, `container.ts`, `escalations-router.test.ts`)**:
  - *Context*: While `DrainDepartmentQueueService` existed for event-driven reactive draining upon connection or case closure, operational managers had no way to manually trigger an immediate re-balance or evacuation of pending queues from the UI.
  - *Resolution*:
    1. Implemented `POST /api/escalations/drain`, guarded by session authentication. Supports draining a specific department via `{ departmentId }` or iterating all active departments when omitted.
    2. Integrates with `DrainDepartmentQueueService` using atomic PostgreSQL `FOR UPDATE OF e SKIP LOCKED` and Least-Connections distribution to ensure safe, race-condition-free allocation without exceeding concurrency caps.
    3. Added test suite in `test/escalation/presentation/escalations-router.test.ts` verifying both targeted and global drain executions.

- **Enriched Escalation Entities with Client and Conversation Context (`escalation.entity.ts`, `escalation.repository.pg.ts`)**:
  - *Context*: The operational triage and SLA rescue desk needed customer name, contact phone, and direct deep links to conversations without requiring client-side N+1 roundtrips across multiple endpoints.
  - *Resolution*:
    1. Extended domain interface `Escalation` with optional `conversationId`, `customerName`, and `customerPhone`.
    2. Rewrote queries in `EscalationRepositoryPg` (`list`, `findById`, `findByCaseId`) to execute a unified query joining `cases c ON c.id = e.case_id`, `conversation conv ON conv.id = c.conversation_id`, and `customer cust ON conv.customer_id = cust.id OR (conv.customer_id IS NULL AND conv.wa_phone = cust.wa_phone)`.
    3. Automatically maps `COALESCE(cust.full_name, conv.wa_profile_name, conv.wa_phone)` as `customerName` and `conv.wa_phone` as `customerPhone`.

- **Queue Wait Times & Escalation Analytics Optimization (`analytics.repository.pg.ts`)**:
  - *Bug Fix*: Fixed average queue wait time calculation in `AnalyticsRepositoryPg`. Previously, active unassigned escalations skewed the average wait time calculation up to 378,946 seconds. The query was corrected to average wait times exclusively for escalations that reached a human agent or were resolved (`e.resolved_at IS NOT NULL OR e.assigned_agent_id IS NOT NULL`).
  - Added workflow type categorization (`c.workflow_type`) into `topEscalationReasons` to allow the root-cause chart to drill down into specific sub-reasons by area.

## [0.2.8] - 2026-11-05

- **Deep Historical Message Search via PostgreSQL Trigram GIN (`search-conversations.use-case.ts`, `conversation.repository.pg.ts`, `0046_message_search_index.sql`)**:
  - *Context*: Support and billing agents required the ability to search not only customer names, surnames, and phones, but also historical messages across past conversations (e.g. searching "quemó la fuente", "corte de fibra", or payment details from previous weeks), similar to WhatsApp Web.
  - *Architectural Design & Performance*:
    1. Created migration `0046_message_search_index.sql` enabling the PostgreSQL `pg_trgm` extension and adding `CREATE INDEX idx_message_body_trgm ON message USING gin (body gin_trgm_ops)`. This enables arbitrary substring search (`ILIKE %q%`) with sub-millisecond execution times over large message volumes without sequential table scans.
    2. Implemented `search(query, options)` in `ConversationRepositoryPg` using an optimized `LEFT JOIN LATERAL` against `message` matching `m.body ILIKE ('%' || $1 || '%') ORDER BY m.created_at DESC LIMIT 1`. This isolates the single most recent matching message per conversation, avoiding expensive `GROUP BY` operations.
    3. Created `SearchConversationsUseCase` and wired endpoint `GET /api/conversations/search?q=...&departmentId=...&limit=...`, returning unified conversation DTOs enriched with `matchedMessage` (message ID, snippet body, author, and timestamp).
    4. Added automated unit tests in `test/conversations/search-conversations.use-case.test.ts`.

## [0.2.7] - 2026-11-05

- **Visual Traceability for Case Closures (`complete-case.use-case.ts`, `list-conversations.use-case.ts`)**:
  - *Problem*: Previously, closing a case only updated internal database states and audit events, leaving no visual system message in the chat timeline. Team members opening past or resolved conversations could not see who resolved the case, when, or with what reason.
  - *Resolution*:
    1. `CompleteCaseUseCase` now persists closing metadata (`closedByAgentId`, `closedByAgentName`, `closedAt`, `closeReason`, `resolutionNote`) directly into `case.context`.
    2. Inserts an in-chat system message (`author: "system"`, `🔒 Caso completado por {actorName} • Motivo: {reasonLabel}{note}`) and broadcasts `MESSAGE_SENT` over SSE.
    3. `ListConversationsUseCase` resolves `lastAttendedBy` taking into account `closedByAgentId`/`closedByAgentName` so that resolved conversations correctly attribute the closing advisor.

- **Paced FIFO Dispatch with Concurrency Cap per Department (`drain-department-queue.service.ts`, `auto-assign-agent.service.ts`, `0045_department_max_concurrent_cases.sql`)**:
  - *Problem & Operational Risk*:
    - When escalated customer cases queued during off-hours or agent absence, no automated mechanism drained them when staff became available without requiring manual dispatch by a supervisor.
    - Conversely, a naive "all-at-once" dump upon agent connection would cause catastrophic agent overload (e.g., 20 simultaneous chats assigned to the first agent starting a shift), while waiting for quorum would create artificial customer starvation and SLA breaches.
  - *Architectural Decision & Solution*:
    - Implemented **Paced FIFO Dispatch with Concurrency Cap**:
      1. Added `max_concurrent_cases INTEGER NOT NULL DEFAULT 6` to the `department` table (migration `0045_department_max_concurrent_cases.sql`), configurable per department from the management panel.
      2. Enhanced `AutoAssignAgentService`: strictly excludes any agent whose active workload in `HUMAN_ACTIVE` meets or exceeds the department's concurrency cap.
      3. Created `DrainDepartmentQueueService`: an event-driven dispatcher that atomically locks and drains the oldest pending escalations using PostgreSQL `FOR UPDATE OF e SKIP LOCKED`, guaranteeing zero race conditions across concurrent processes.
      4. Wired reactive triggers:
         - **On Case Completion / Cancellation**: when an agent completes or cancels a case (`CompleteCaseUseCase`), a slot frees up and the next pending department case is drained immediately.
         - **On Agent Availability Toggle**: when an agent turns on `autoAssignEnabled` (`UpdateAgentAvailabilityUseCase`), pending cases drain up to their free capacity.
         - **On Realtime SSE Connection**: when an agent connects in the morning (`RealtimeRouter`), their available slots drain automatically without overwhelming them.
    - Added unit test suite in `test/escalation/services/drain-department-queue.service.test.ts` (100% passing).


- **Mitigation of False Payment Confirmations & Elimination of Rigid Canned Responses (`process-buffered-messages.use-case.ts`, `resolve-reply-template.ts`, `billing-balance.workflow.ts`, `interpret-message.prompt.ts`)**:
  - *Context & Damage*:
    1. *False Payment Confirmations*: When a client sent text stating their intent to pay (e.g. "quiero pagar", "para pagar", "ya pagué") without attaching any image or voucher, the assistant falsely responded: `¡Recibido, gracias! 🙌 Estamos verificando tu pago de $X y te confirmamos por aquí mismo en cuanto quede listo...` and escalated to Cartera as if a receipt had been delivered. This falsely led customers to believe their payment was verified and processed when no transaction details or proof existed.
    2. *Inappropriate Canned Greetings on Explicit Payment Requests*: When a client asked for payment accounts or deposit details (e.g. "Me podría mandar el número para de positarle gracias"), the system miscategorized the query as `general.inquiry` or fell back to `CLARIFY_TEMPLATE`, returning a canned first-contact greeting: `¡Hola! 👋 ¿En qué te puedo ayudar hoy? ¿Tienes algún inconveniente con tu internet, pagos, o prefieres hablar con un especialista?`. This ignored the customer's actual question and repeated an opening greeting mid-conversation.
  - *Root Cause*:
    1. In `process-buffered-messages.use-case.ts`, `interpretation.intent === "billing.record_payment"` unconditionally fired the receipt confirmation message and escalated to Cartera regardless of whether `visualReceipt` was `true` or `false`.
    2. Bank account numbers and payment deposit instructions were miscategorized under `general.inquiry` (General department) instead of Facturación (`billing`), and `CLARIFY_TEMPLATE` was a rigid canned opening greeting. Furthermore, `composeReply` never received the client's inbound text (`customerText`).
  - *Resolution*:
    1. Guarded receipt confirmation strictly behind `visualReceipt === true`. When a customer writes about paying without an image or receipt attached (`visualReceipt === false`), the assistant now asks specifically: *"Para poder verificar y registrar tu pago en el sistema, por favor envíanos una foto o captura del comprobante de transferencia o depósito bancario."*, keeping automation active.
    2. Introduced canonical intent `billing.payment_methods` mapped to the Billing department (`BILLING_BALANCE`). When triggered, `billing-balance.workflow.ts` delivers authorized bank accounts (Banco Pichincha, Banco Guayaquil, Produbanco) directly without requiring cédula validation, setting state to wait for the receipt.
    3. Added `customerText` to `ComposeReplyInput` and passed it from `ProcessBufferedMessagesUseCase` so `composeReply` generates context-aware, coherent responses tailored to the customer's specific query.
    4. Replaced generic opening canned greetings in `resolve-reply-template.ts` with contextual clarifying phrasing: *"No logré comprender del todo tu solicitud. ¿Podrías indicarme si necesitas ayuda con soporte técnico de internet, pagos y facturación, o prefieres comunicarte con un asesor?"*.
    5. Added migration `0044_prompt_interpret_payment_methods.sql` adding `billing.payment_methods` to `department_case_routing` and publishing Version 5 of `interpret_message`.
- **Multi-Contract Discovery Context Retention (`support-internet.workflow.ts`, `support-internet.context.ts`)**:
  - *Context*: During contract disambiguation, when a customer selected option 1 or clarified *"No es el 2"*, the advisor's panel lost visibility of the alternative contracts because `pendingContracts` was wiped from the case context.
  - *Resolution*: Added `availableContracts` to `SupportInternetContext` and retained all discovered customer contracts throughout the lifecycle of the case, allowing human advisors to switch between contracts in the panel.

## [0.2.5] - 2026-11-04

- **Quality Supervision Refinement: Burst Utterances, SLA Latency vs Politeness & Proactive Follow-ups (`analyze-agent-conversation.prompt.ts`)**:
  - *Context*: Supervisors identified critical false positives in quality assessments:
    1. Agents sending a question followed immediately by `?` or a typographical fix (e.g. `Buenas tardes, cómo continua con su servicio` + `?` seconds later) were severely penalized with `[Falta de respeto] «?»` for isolated punctuation.
    2. Response latency (e.g. agent replying 2–3 hours later) was penalizing polite, helpful messages (e.g. `Por favor me comenta cómo continua con su servicio`) as aggressive disrespect or abandonment, dropping the cordiality score to critical (<40).
    3. Proactive follow-ups by agents after customers went silent were falsely classified as "abandono/descuido".
  - *Changes*:
    - Enforced burst message cohesion: instructions mandate that consecutive messages sent in close succession (1–2 minutes) must be evaluated as a single cohesive utterance; isolated punctuation (`?`, `!`) or typo corrections are never treated as disrespect or impatience.
    - Strict separation between SLA latency and conversational politeness: response delays must only be reported under `efficiencyNotes` or as low/medium severity `inefficiency`, preserving cordiality scores for polite and professional phrasing.
    - Clarified customer silence vs agent abandonment: agent follow-ups when a client goes silent are recognized as proactive customer care, whereas neglect is reserved exclusively for unaddressed open inquiries left by customers.
    - Added unit test suite in `test/quality/analyze-agent-conversation-prompt.test.ts`.

## [0.2.4] - 2026-11-04

- **Multimodal Quality Analysis & Voice Note Transcription (`run-quality-analysis.use-case.ts`, `analyze-agent-conversation.prompt.ts`)**:
  - *Context*: Quality analysis previously evaluated only raw message bodies. When customers sent WhatsApp audio notes or receipts, the AI received empty or placeholder text (e.g. `[audio]`), falsely penalizing agents for abandonment or lack of responsiveness when responding to customer voice notes.
  - *Changes*:
    - Implemented `resolveMessageContent` in `RunQualityAnalysisUseCase` to dynamically execute `transcribeAudio` for audio voice notes, and `extractReceiptData` for images and PDF documents.
    - Updated `ANALYZE_AGENT_CONVERSATION_SYSTEM_PROMPT` with explicit rules to evaluate agent replies within the full context of transcribed voice notes, documents, and vouchers.
    - Instructed the model to directly highlight infractions at the beginning of the summary before providing constructive pedagogical recommendations.
    - Sanitized chunk summaries in `buildFinalQualityReview` to eliminate duplicate "Eficiencia:" sections.

- **ESLint 10 & Clean Code Governance Implementation (`eslint.config.js`, `package.json`)**:
  - *Context*: The backend was missing automated static analysis enforcement for Clean Code practices, resulting in oversized modules, untyped `any` leaks, and dead code accumulation.
  - *Changes*:
    - Installed modern ESLint 10 with `@typescript-eslint` flat configuration.
    - Aligned TypeScript dependency to stable `^5.9.3` (`^5.8.3` semver) to resolve AST parser incompatibilities with `typescript-eslint`.
    - Added automated npm scripts: `pnpm run lint` and `pnpm run lint:fix`.
    - Configured rules:
      - `max-lines`: Warns on files exceeding 400 lines (ignoring comments/whitespace), establishing a target standard for ongoing modular refactoring.
      - `@typescript-eslint/no-explicit-any`: Enforces type safety by warning on explicit `any` usage.
      - `@typescript-eslint/consistent-type-imports`: Enforces explicit `type` imports for cleaner architecture and bundling.
      - `no-console`, `no-debugger`, `no-duplicate-imports`: Prohibits stray debugger statements, duplicate imports, and raw console logging in favor of structured Pino logging.
    - Fixed empty catch blocks in `meta-templates-gateway.http.ts` and `message-templates.router.ts` with explicit explanatory comments.
    - Cleaned up duplicate and unused type imports across case and escalation use cases.

## [0.2.3] - 2026-11-04

- **AI Automation Deactivation Upon Agent Assignment & Case Claim**:
  - *Damage*: When an AI assistant escalated a conversation to a human department or an agent took control, subsequent customer incoming messages could still trigger the AI bot to reply automatically, talking over the human agent or giving contradictory advice.
  - *Root Cause*: Arbitration (`CaseArbitrationService`) did not treat active cases with an assigned agent as strictly human-owned if status was not yet `HUMAN_ACTIVE`, and assignment / claim / transfer use cases did not automatically persist `automation_enabled = false` on the case or publish realtime deactivation events.
  - *Resolution*:
    - Reinforced `CaseArbitrationService` and `ProcessBufferedMessagesUseCase` to strictly return `REQUEST_HUMAN` for any non-terminal case with `assignedAgentId` set or with status `HUMAN_ACTIVE`/`ESCALATED`, preventing any automated bot messages while human staff are assigned.
    - Updated `AssignCaseUseCase`, `ClaimCaseUseCase`, and `TransferCaseUseCase` to automatically disable case automation (`setAutomationEnabled(false)`), append `AUTOMATION_DISABLED` audit events, sync `conversation.active_case_id`, and broadcast `AUTOMATION_DISABLED` and `HUMAN_ASSIGNED` realtime events.
    - Added unit test coverage in `test/cases/use-cases/process-buffered-messages.use-case.test.ts`.

## [0.2.2] - 2026-10-30

- **Contextual Intent-Driven Routing & Elimination of Rigid Regex Bypasses**:
  - *Damage*: A rigid keyword-based regex block (`isPaymentSubmission`) intercepted messages before AI interpretation. This created two serious failure modes:
    1. *Misrouting technical outages*: When a customer reported a service failure while mentioning a payment or attaching a voucher (e.g. *"No tengo internet, pero ya pagué en la mañana el servicio"*), the hardcoded regex hijacked the ticket and routed it to Cartera, ignoring that the user had an active internet outage needing technical support.
    2. *Brittleness to natural language*: When a customer reported a payment using terms not present in the hardcoded regex (or when OCR didn't extract fields), the regex evaluated to false and trapped the user in an automated balance inquiry asking for their cédula.
  - *Root Cause*: Rigid keyword checks attempted to replace AI natural language understanding with regular expressions, bypassing message history and full burst context.
  - *Resolution*:
    - Completely removed the pre-NLU regex bypass `isPaymentSubmission` from `ProcessBufferedMessagesUseCase`.
    - Enriched `prepareText` to always supply full media context (`[Adjunto imagen...]`, `[Adjunto documento...]`, audio transcripts, GPS coordinates) alongside message bursts and recent conversation history to `interpretMessage`.
    - Reinforced normative intent priority rules in `interpret-message.prompt.ts`:
      - Outages/technical issues take precedence (`support.internet`) even when payment proof is attached, recording payment entities in context for technicians.
      - Payment reports without technical failures (`billing.record_payment`) in any natural language phrasing escalate immediately to Cartera, acknowledge receipt, and silence the bot without asking for cédula.
    - Verified all test suites pass with 492 tests across 87 files.

- **WhatsApp Video & Media Ingestion, Classification & Multimodal Visual Analysis**:
  - *Damage*: Video messages received from WhatsApp (such as customer recordings of blinking router lights, damaged cables, or payment confirmations) were either dropped, misclassified as generic documents, or ignored by the AI reasoning engine, leaving the bot blind to the actual visual evidence provided by the customer.
  - *Root Cause*: Ingestion classification omitted video MIME types and extensions, and the reasoning pipeline (`prepareText`) lacked visual extraction for video and document media types.
  - *Resolution*:
    - Enhanced `parseZernioWebhookPayload` and `ZernioHistorySyncWorker` to accurately detect video attachments (`type === "video"` or MIME types `video/*` and extensions `.mp4`, `.mov`, `.webm`, `.3gp`, `.mkv`).
    - Integrated multimodal visual analysis in `GeminiAdapter.extractReceiptData` and `ProcessBufferedMessagesUseCase.prepareText` to process videos, images, and documents, automatically extracting visual scene descriptions (e.g. `[Adjunto video: router con luz roja LOS parpadeando]`) and receipt data.
    - Added unit test coverage in `test/cases/use-cases/process-buffered-messages.use-case.test.ts` and `test/conversations/parse-zernio-webhook.test.ts`.

- **Preservation of Line Breaks and Multiline Structure in Quick Replies**:
  - *Damage*: Quick replies containing instructions with multiple paragraphs, bullet points, and contract terms (e.g. equipment return requirements, payment instructions) had all line breaks collapsed into a continuous, illegible block of text.
  - *Root Cause*: Input and resolution use cases did not normalize Windows CRLF (`\r\n`) or literal backslash-escaped sequences (`\\n`), and AI tone refinement prompts lacked instructions to preserve paragraph and list structures.
  - *Resolution*:
    - Standardized line-break normalization (`\r\n` and `\\n` -> `\n`) in `CreateQuickReplyUseCase`, `UpdateQuickReplyUseCase`, and `ResolveQuickReplyUseCase`.
    - Added structural preservation directive to `buildRefineQuickReplyTonePrompt` ensuring AI-assisted tone improvements preserve bullet points, lists, and line breaks.
    - Added unit and router integration tests validating multiline preservation.

- **Persistent Local Media Storage & Streaming (LocalMediaStorageAdapter)**:
  - *Damage*: WhatsApp and Zernio temporary media URLs expire after hours or days, causing broken image/video links in past conversation histories and failing downstream vision/OCR processing.
  - *Root Cause*: Lack of local persistence for ingested media files; media endpoints acted only as a passthrough proxy.
  - *Resolution*:
    - Implemented LocalMediaStorageAdapter satisfying MediaStoragePort to persist media locally under MEDIA_STORAGE_PATH (storage/media) with Docker volume support.
    - Added dual-layer caching (in-memory LRU + disk persistence) in conversations.router.ts.
    - Implemented HTTP Range Requests (Accept-Ranges: bytes) enabling seeking and smooth streaming for WhatsApp audio and video in frontend clients.
    - Added automatic retry with zernioAccountId parameter when external Zernio requests return 400/404.

- **Direct Case Transfer to Agents & In-Chat Traceability**:
  - *Damage*: Case transfers were restricted to department IDs only without direct agent assignment, and agents could not see transfer or assignment history inside the conversation timeline.
  - *Root Cause*: TransferCaseUseCase did not accept "toAgentId", lacked auto-assignment dispatch, and did not emit system messages into the message repository.
  - *Resolution*:
    - Enhanced TransferCaseUseCase to accept "toAgentId" or "toDepartmentId" with auto-assignment fallback to eligible agents.
    - Registered visible system audit messages (author: "system") in the conversation history upon case transfers, manual assignments, and take-control actions for human agent visibility.
    - Broadcasted real-time WebSocket events (MESSAGE_SENT, HUMAN_ASSIGNED, HUMAN_UNASSIGNED).

- **Network Connection Testing & OLT Subnet Traversal**:
  - *Damage*: Testing connections to OLTs located behind MikroTik routers in private subnets failed when the MikroTik microservice was offline or when credentials were omitted.
  - *Root Cause*: Lack of parent router credential hydration and TCP socket fallback probing.
  - *Resolution*:
    - POST /api/admin/settings/network/test-connection now hydrates host, port, and credentials from local database topology.
    - Direct TCP socket fallback probe with latency measurement and parent router reachability checks for OLTs on private subnets.

## [0.2.1] - 2026-10-29

### Added
- **Network Topology Bulk Import (`POST /api/admin/settings/network/import`)**: Enables bulk JSON topology ingestion for MikroTik routers and internal OLTs directly from admin settings without requiring deployment scripts or CI secrets. Supports both `host`/`ip` and `username`/`user` notations with automatic deduplication.
- **Network Topology Backup Export (`GET /api/admin/settings/network/export`)**: Full network topology export with decrypted vault credentials for authorized administrators, allowing portability and cross-environment migration between development, test, and production.
- **Sample Topology Template**: Added `docs/network-topology-sample.json` documenting the expected payload structure for bulk network provisioning.

## [0.2.0] - 2026-10-28

### Added
- **Multi-Queue Availability for Agents (`activeDepartmentIds`)**: Added migration `0042_agent_active_department_ids.sql` providing `active_department_ids TEXT[]` column. Agents can now independently toggle availability per department (e.g. active in primary department, paused in substitute department).
- **Availability Management Endpoint**: `PUT /api/auth/me/availability` supporting `{ autoAssignEnabled: boolean, activeDepartmentIds: string[] }`.
- **Live Balance Synchronization**: Added `SyncCaseBalanceUseCase` and `POST /api/cases/:id/sync-balance` to trigger real-time balance queries via n8n (`CHECK_BALANCE`) without reopening or restarting cases.
- **Contract & Network Data Enrichment**: Enhanced `SyncCaseDataUseCase` to extract and persist `sectorNom`, `barrioNom`, and contract arrays from ERP/Excel data feeds.
- **Enriched OLT Diagnostic Telemetry**: Preserved `_history`, `failedStep`, and CLI execution traces in `TriggerCaseDiagnosticUseCase`, dispatching full diagnostic context to operational audit logs and WebSockets.

### Fixed
- **Image False Positives as Payment Vouchers**:
  - *Damage*: Non-receipt images (e.g. photos of broken routers, red ONT lights, offline TV screens) were falsely classified as payment vouchers, trapping customers in `BILLING_BALANCE` with an automated message *"Estamos verificando tu comprobante de pago..."* and halting technical support.
  - *Root Cause*: In `GeminiVisionAdapter` and `process-buffered-messages.use-case.ts`, an empty receipt entity extraction object defaulted to affirmative receipt handling instead of routing to standard NLU.
  - *Resolution*: Introduced explicit `isReceipt: boolean` flag in vision analysis. Non-receipt images are routed through standard NLU with image captions/context into their appropriate queues (e.g. `SUPPORT_INTERNET`).
- **Frozen Case Balance Snapshot**:
  - *Damage*: Case balance remained permanently frozen at intake value ($22.58 snapshot), preventing agents from observing on-demand accounting updates or client bank transfers.
  - *Root Cause*: Missing balance re-query use case and communication pipeline with accounting workflows.
  - *Resolution*: Implemented `SyncCaseBalanceUseCase` calling n8n `CHECK_BALANCE` and notifying frontend via `case:updated` WebSocket event.
- **Missing Sector & Neighborhood in Internet Support**:
  - *Damage*: Technicians only saw raw MikroTik router slugs rather than human-readable sector and neighborhood names.
  - *Root Cause*: n8n `find-cliend-contract.json` omitted `sector_nom` and `barrio_nom` mapping.
  - *Resolution*: Mapped `sectorNom` and `barrioNom` across n8n, domain entities, and database context.
- **Database Migration Collision**:
  - *Damage*: Concurrent migration file collisions on sequence `0041` during branch merges with `develop`.
  - *Resolution*: Renumbered agent department availability migration to `0042_agent_active_department_ids.sql`.

## [0.1.2] - 2026-10-16

### Added
- **AI Settings**: Endpoint `POST /api/admin/settings/ai/models` to discover and list compatible AI models live from Google Gemini and Ollama APIs.
- **Cost & Capability Tiers**: Classification of inference models into economy, balanced, and performance tiers with recommended indicators.
- **Embedding Models Discovery**: Automated retrieval and dimension alignment for embedding models (e.g. `text-embedding-004` at 768 dims).
- **Security & Secret Protection**: Strict payload-only credential transmission with masking and merging (`mergeSecret`), avoiding sensitive URL query parameters or credential leaks in logs/responses.

## [0.2.16] - 2026-11-12

### Added & Improved

- **Sticker Support Documentation**: Added detailed changelog entry describing backend and frontend support for sending/receiving WhatsApp stickers, including media type handling, UI rendering, and size limits.
- **Unassigned Case SLA Alerts**: Documented new real‑time alerts for cases without assigned agents that breach SLA, including Telegram notifications and frontend operational inbox enhancements.
- **Telegram Operations Panel**: Updated changelog with description of the new Telegram Ops module, centinela, digests, and webhook integration.
- **Link Handling Fixes**: Recorded improvement making URLs clickable directly in the UI, removing the need to copy‑paste links.
- **Sticker & Emoji Handling Refactor**: Noted removal of hard‑coded message patterns for stickers/emojis and semantic detection improvements.
- **Documentation Sync**: Added references to updated `docs/` files (`FOLDER_STRUCTURE.md`, `spec/06_BACKEND_GAPS.md`) to keep architectural docs aligned with code changes.

All changes follow project conventions, pass linting, type‑checking, and full test suite.