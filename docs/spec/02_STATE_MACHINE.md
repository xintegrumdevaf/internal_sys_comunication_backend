# 02_STATE_MACHINE.md

## 1. Estados del `Case`

| Estado | Significado | Automatización posible |
|---|---|---|
| `NEW` | Caso creado, ningún paso procesado aún | sí |
| `ACTIVE` | Workflow corriendo; es el caso activo de la conversación | sí |
| `WAITING_USER` | Pausado esperando un dato/confirmación del cliente | sí |
| `PAUSED` | El usuario cambió de tema; espera ser retomado | sí (al reactivarse) |
| `ESCALATED` | Requiere humano; automatización deshabilitada | no |
| `HUMAN_ACTIVE` | Un agente está atendiendo activamente | no (salvo reactivación explícita) |
| `COMPLETED` | Resuelto | n/a |
| `EXPIRED` | Sin actividad más allá del umbral configurado | n/a |
| `CANCELLED` | Cancelado explícitamente | n/a |

`automation_state.enabled` es **independiente** del estado del caso: `true` por defecto en `NEW/ACTIVE/WAITING_USER/PAUSED`; se fuerza a `false` al entrar a `ESCALATED`/`HUMAN_ACTIVE`; solo una acción explícita de agente (`POST /api/cases/:id/reactivate-automation`) lo vuelve a `true`, conservando el `context` acumulado.

## 2. Transiciones válidas

| Desde | Evento | Hacia | Guarda |
|---|---|---|---|
| `NEW` | primer paso ejecutado sin error | `ACTIVE` | — |
| `ACTIVE` | paso requiere dato del usuario | `WAITING_USER` | — |
| `WAITING_USER` | usuario responde, interpretado como respuesta al paso pendiente | `ACTIVE` | `interpretation.type ∈ {ANSWER, CONTINUE}` sobre este caso |
| `ACTIVE`/`WAITING_USER` | nueva intención distinta, alta confianza | `PAUSED` (este caso) + activa/crea otro `Case` | `confidence ≥ threshold(intent)` y `intent ≠ workflow_type` actual |
| `PAUSED` | usuario retoma el tema | `ACTIVE` | caso no expirado |
| `ACTIVE`/`WAITING_USER` | error no recuperable / baja confianza sostenida / excepción técnica / solicitud explícita de humano | `ESCALATED` | ver §4 |
| `ESCALATED` | agente toma el caso | `HUMAN_ACTIVE` | agente pertenece al `department` del caso (o es admin global) |
| `HUMAN_ACTIVE`/`ESCALATED`/`ACTIVE`/`WAITING_USER` | agente cierra manualmente | `COMPLETED` | `closeReason ∈ {'RESOLVED', 'CLIENT_NO_RESPONSE'}`; drena cola de departamento reactivamente |
| `ACTIVE`/`HUMAN_ACTIVE` | agente o sistema agenda seguimiento | `WAITING_USER` | `scheduled_at` configurado; pasa a sección "En Espera", libera cupo concurrente de agente y drena cola reactivamente |
| `WAITING_USER` (`scheduled_at <= NOW()`) | vence fecha agendada | `WAITING_USER` | Emite `CASE_SCHEDULED_REMINDER` (notificación interna a agentes); agente envía plantilla WhatsApp |
| `ACTIVE` | workflow llega a paso terminal exitoso | `COMPLETED` | — |
| `ACTIVE`/`PAUSED`/`WAITING_USER` | cancelación explícita | `CANCELLED` | — |

**Regla dura:** El cierre del caso es responsabilidad manual del agente. Al completar un caso, el agente debe especificar si se trata de un **Cierre normal** (`RESOLVED`) o un **Cierre por falta de respuesta** (`CLIENT_NO_RESPONSE`). Ningún proceso automatizado cierra casos sin intervención del personal. Retomar nunca es reiniciar.
Al pasar un caso a `WAITING_USER` ("En Espera") o `COMPLETED`, el cupo concurrente en `HUMAN_ACTIVE` se libera inmediatamente y se invoca reactivamente el despachador FIFO (`DrainDepartmentQueueService`) para asignar el próximo ticket en cola.

## 3. `SUPPORT_INTERNET` — ejemplo de referencia para construir el motor

```mermaid
stateDiagram-v2
    [*] --> VALIDATE_CLIENT
    VALIDATE_CLIENT --> CHECK_BALANCE: cliente validado
    VALIDATE_CLIENT --> WAITING_USER_CLIENT: faltan datos de cliente
    WAITING_USER_CLIENT --> VALIDATE_CLIENT: usuario responde

    CHECK_BALANCE --> RESPOND_DEBT: tiene deuda
    RESPOND_DEBT --> [*]: ESCALATED (Soporte Técnico, SUPPORT_DEBT_ESCALATED)

    CHECK_BALANCE --> DIAGNOSTIC: sin deuda
    DIAGNOSTIC --> WAITING_USER_DIAGNOSTIC: necesita info del usuario
    WAITING_USER_DIAGNOSTIC --> DIAGNOSTIC: usuario responde (continúa DESDE aquí)
    DIAGNOSTIC --> [*]: resuelto → COMPLETED
    DIAGNOSTIC --> ESCALATE: no resoluble automáticamente
    ESCALATE --> [*]: ESCALATED
```

Regla explícita: al volver de `WAITING_USER_DIAGNOSTIC` el motor continúa **desde `DIAGNOSTIC`**, nunca desde `VALIDATE_CLIENT` ni `CHECK_BALANCE`, salvo que una regla de negocio lo exija (p. ej. han pasado más de X horas y se requiere re-validar saldo).

## 4. Un solo caso automatizado activo por conversación — arbitraje

`conversation.active_case_id` apunta al único `Case` en estado automatizable. Ante una nueva interpretación de intención mientras hay un caso activo, la API (no el LLM) decide:

1. Si la intención coincide con el `workflow_type` del caso activo → continuar.
2. Si es `CONTINUE`/`ANSWER`/`CONFIRM` genérico → continuar el caso activo (nunca crear uno nuevo).
3. Si es `NEW_INTENT`/`CHANGE_TOPIC` distinto y de alta confianza → `PAUSE` el caso activo, buscar un `Case` `PAUSED` del nuevo `workflow_type` no expirado (reactivarlo) o crear uno nuevo, y activarlo.
4. Si `interpretation.type = UNCLEAR` o confianza media → responder pidiendo aclaración, sin crear ni pausar nada.

Esta lógica vive en un `CaseArbitrationService` de la API — nunca en el prompt del LLM.

## 5. Política de errores

| Tipo | Ejemplos | Acción por defecto |
|---|---|---|
| `BUSINESS_ERROR` | Cliente sin contrato, dato inválido | Responder al usuario, permanecer en el paso |
| `VALIDATION_ERROR` | Formato de dato incorrecto | Re-preguntar |
| `TIMEOUT` | n8n/herramienta no responde | Retry (idempotente) → agotado → `ESCALATE` |
| `EXTERNAL_SERVICE_ERROR` | MikroTik/Excel caído | Retry limitado → `ESCALATE` |
| `AI_ERROR` | LLM sin respuesta interpretable o proveedor rechazado (`401`/`402`/`403`/`429`/caída) | Si es retryable, reintentar 1 vez; errores de facturación/credenciales (`401`/`402`/`403`) no reintentan → propagar `_aiError` y `ESCALATE` inmediato con motivo `AI_ERROR` (prioridad `high`), sin enviar `CLARIFY` ni disfrazarlo como `IA no entendió` |
| `UNSUPPORTED` | Intención sin workflow definido | Responder que se deriva → `ESCALATE` al departamento por defecto |
| `NOT_FOUND` | Recurso no encontrado | Tratar como `BUSINESS_ERROR` |

Todo error no recuperable tiene ruta definida; no todo error escala.

## 6. Reintentos e idempotencia

- Acciones idempotentes (consultas de solo lectura: balance, contrato, diagnóstico): retryable con backoff exponencial, `maxAttempts` configurable por acción.
- Acciones no idempotentes (enviar WhatsApp, registrar un pago): `idempotency_key` obligatoria (`hash(caseId, action, canonicalize(input))`); un reintento con la misma key devuelve el resultado ya registrado, no repite el efecto.
- Acciones que agotan reintentos quedan `workflow_execution.status = FAILED` y disparan `CASE_ESCALATED` si el paso era bloqueante.

## 7. Confianza de IA

`confidence < threshold(intent)`:
- Si hay caso `ACTIVE`/`WAITING_USER` → se asume `CONTINUE` sobre ese caso; si el paso pendiente requiere el dato, se re-pregunta con el texto original del paso.
- Si no hay caso activo → se pide aclaración con opciones, nunca se adivina el workflow.
- `threshold` configurable por `intent` (p. ej. `billing.*` exige más certeza que `support.*` por implicar montos).

## 8. Expiración

`case.expires_at = last_activity_at + expiration_hours(workflow_type)`, configurable por tipo de workflow (nunca hardcodeado). Un proceso periódico (o cálculo perezoso al leer el caso) mueve a `EXPIRED` los casos vencidos en estado no terminal. Un caso `EXPIRED` no bloquea abrir un `Case` nuevo del mismo `workflow_type` en la misma conversación más adelante.

## 9. Departamento es ortogonal al motor de workflow

**El departamento nunca determina qué acción de n8n se ejecuta.** El motor de workflow (`WorkflowDefinition`) decide el siguiente paso únicamente en función de `workflow_type` + `current_state` + resultado del paso anterior — nunca consulta `department_id`. Un mismo `Case` de `BILLING_BALANCE` puede, dentro de su propio flujo, terminar llamando a `RECORD_PAYMENT` y `APPLY_BANK_ACCOUNT` sin que eso implique "saltar a otro departamento": son pasos internos de ese workflow.

`department_id` se resuelve por una tabla de mapeo simple `workflow_type → department_id` (configuración, no código):

```
SUPPORT_INTERNET  → SUPPORT
BILLING_BALANCE   → BILLING
SALES_PACKAGES    → SALES
GENERAL_INQUIRY   → null   (sin departamento; solo se le asigna uno si no se encuentra respuesta y se decide escalar — candidato por defecto: SALES, a confirmar con el negocio)
```

Con override explícito cuando el negocio lo requiera (ej. `SALES_PACKAGES` que escala nunca cae en `SUPPORT`, va siempre a `SALES` — caso E del negocio original). Esto reemplaza cualquier heurística de keywords sobre el texto del mensaje (el problema detectado en el sistema legacy, `docs/spec/historical/ARCHITECTURE_CURRENT.md`).

Si el `workflow_type` no puede determinarse (intención no clasificable, ver §10), el caso queda temporalmente **sin `department_id`** — no se le asigna un departamento por defecto a ciegas.

## 10. Intención no clasificable — pool de triage

Cuando la interpretación de IA es `UNCLEAR` de forma sostenida (reintento agotado, §7) o el `intent` no mapea a ningún `WorkflowDefinition` conocido (`UNSUPPORTED`, §5):

1. Se crea (o se mantiene) el `Case` con `workflow_type = null`/`"UNCLASSIFIED"` y `department_id = NULL`.
2. Se crea una `Escalation` con `department_id = NULL` — visible para todo agente con `role IN ('manager','admin')` (`01_DATA_MODEL.md` §7), no solo el admin global.
3. Un manager/admin, al revisarlo, lo reclasifica: asigna `workflow_type`/`department_id` manualmente, o lo atiende directo como humano.
4. Al cliente se le responde con un mensaje de negocio neutro ("un asesor revisará tu solicitud"), nunca "no pude entender tu mensaje" en crudo.

## 11. Asignación humana y edición

`case.assigned_agent_id` determina quién puede escribir (responder, ejecutar acciones de agente) sobre un caso una vez que pasó a `HUMAN_ACTIVE`/`ESCALATED`:
- `NULL` → cualquier agente con visibilidad sobre ese caso puede **reclamarlo** (`POST /api/cases/:id/claim`, `03_API_CONTRACT.md` §C.2), lo que fija `assigned_agent_id`.
  - **Adopción de departamento en Triage / General**: Si el caso se encuentra en el pool de triage (`department_id IS NULL`) o en el departamento de fallback `General`, al ser reclamado o respondido por un asesor especializado (con `primary_department_id` definido, ej. Facturación), el caso adopta automáticamente el departamento primario del asesor (`departmentId = agent.primaryDepartmentId`), actualizando tanto la entidad del caso como el registro de escalación. Si el caso ya pertenecía a un área técnica especializada (ej. `Soporte Técnico`), la asignación no altera dicho departamento; para moverlo entre áreas técnicas debe usarse la acción explícita de transferencia (`POST /api/cases/:id/transfer`).
- Asignado → solo ese agente (o un `manager`/`admin` de su departamento, vía `reassign`) puede actuar; el resto de agentes lo ve en modo lectura si `department.visibility='shared'`.
- Un caso puede ser visible sin estar asignado (bandeja compartida); la asignación es lo que bloquea la edición, no la visibilidad.

## 12. Buffer de mensajes (debounce) y composición de respuesta

**Buffer/debounce**: vive en la API (Redis), no en n8n. Cada mensaje inbound de una conversación reprograma un temporizador corto (configurable, p. ej. 4-5s). Al vencer sin mensajes nuevos, se toman todos los mensajes acumulados desde el último procesamiento y se pasan **juntos** a interpretación (uno o varios mensajes concatenados/ordenados cronológicamente como una sola unidad de trabajo) — reemplaza el patrón de Data Table + `Wait` que existía en n8n.

**Interpretación y composición de respuesta**: ambas viven en la API, vía `AIProviderPort` (no en n8n — ver `03_API_CONTRACT.md` §A y `04_N8N_WORKFLOW_SPEC.md` §1):
- `interpretMessage(...)` → `{ type, intent, entities, confidence }`, usado por `CaseArbitrationService`/el motor para decidir transición.
- `composeReply(...)` → texto final para el cliente. Cada estado de un `WorkflowDefinition` declara **o bien** un template estático con variables del `context` (preferido: determinista, fácil de auditar, cumple "el cliente nunca ve detalles internos" sin depender de que el LLM se comporte) **o bien** delega en `composeReply` para redactar naturalmente a partir del resultado estructurado del paso — nunca al revés (el LLM nunca decide *qué* decir, solo puede ayudar a decir *cómo* decirlo de forma más natural sobre una plantilla/resultado ya decidido por la API).

## 13. Datos esperados por paso, reintentos, y escalación por información insuficiente

Este es el mecanismo general (no un parche por campo): **cada estado que entra en `WAITING_USER` declara explícitamente qué datos necesita para continuar**, y ese contrato (no la IA) es lo que decide cuándo hay suficiente información y cuándo hay que escalar.

```ts
type WaitingStep = {
  pendingQuestion: string;         // texto exacto que se le muestra al cliente (o template hint para composeReply)
  requireAll?: string[];           // TODAS estas claves de "entities" deben estar presentes para continuar
  requireAny?: string[];           // BASTA con UNA de estas claves (ej. desambiguar contrato: nombre O dirección O serial)
  maxAttempts?: number;            // default 2
};
```

Ejemplos:
- `VALIDATE_CLIENT` (primera pregunta): `{ pendingQuestion: "¿podrías confirmar tu número de cédula?", requireAll: ["nationalId"] }`.
- `VALIDATE_CLIENT` (múltiples contratos encontrados, desambiguar): `{ pendingQuestion: "Encontré más de un contrato a tu nombre, ¿me confirmas tu dirección o el nombre completo del titular?", requireAny: ["address", "fullName"] }`.
- `RECORD_PAYMENT` (esperando comprobante): `{ pendingQuestion: "Envíame la foto de tu comprobante de pago", requireAll: ["amount", "reference"] }` — los valores de `entities` en este caso salen de `extractReceiptData` (`03_API_CONTRACT.md` §A.2), fusionados al mismo `entities` que evalúa este contrato, no por un camino aparte.

**Flujo de decisión** (en el motor de workflow, no en el prompt):
1. Interpretación llega con `type=ANSWER`/`CONTINUE` sobre el paso actual.
2. Si `requireAll` está definido: ¿están **todas** esas claves presentes en `entities` (no vacías)? Si sí → continuar con esos valores como `input` de la siguiente acción.
3. Si `requireAny` está definido: ¿está **al menos una**? Si sí → continuar.
4. Si falta algo: incrementar `case.context.waitingAttempts` (contador por paso, se resetea al entrar a un `WaitingStep` nuevo).
   - `waitingAttempts < maxAttempts` → volver a preguntar, idealmente solo por lo que falta (`composeReply` recibe `missingFields` para redactar algo como "no logré leer el número de comprobante, ¿me lo confirmas?" en vez de repetir la pregunta completa desde cero — evita el bug de "pregunta idéntica 3 veces").
   - `waitingAttempts >= maxAttempts` → `ESCALATED` (`automation.enabled=false`), con `reason: "No fue posible obtener {campos faltantes} tras {N} intentos"` en el resumen estructurado (`03_API_CONTRACT.md` §D) — el departamento de la escalación es el mismo del `Case` (`§9` de este documento), no uno genérico.

**La IA nunca decide escalar.** Solo reporta qué pudo extraer (`entities`) y con qué confianza; el motor es quien compara eso contra `requireAll`/`requireAny` y decide reintentar o escalar. Esto es deliberado: si dejáramos que el LLM decidiera "no puedo procesar esto, escalo", perderíamos determinismo justo en el punto más importante (cuándo un cliente necesita un humano).

## 14. Reutilización de identidad ya validada en la misma conversación (obligatorio, no opcional)

**Regla dura**: si `VALIDATE_CLIENT` ya identificó al cliente en algún caso previo de esta misma conversación, **ningún caso posterior de esa conversación vuelve a pedir la cédula**. Esto no es una optimización, es un requisito — pedir la misma identificación varias veces en una sola conversación es exactamente el defecto que se buscaba eliminar desde el diseño original (`00_OVERVIEW.md` §5: "la IA nunca inventa ni vuelve a pedir datos ya obtenidos").

Mecanismo (vive en la API, no en el prompt ni en n8n):

1. Cuando `VALIDATE_CLIENT` resuelve un único contrato con éxito, la API:
   - resuelve o crea el `Customer` correspondiente (por `national_id`),
   - fija `conversation.customer_id` (columna que ya existe, `01_DATA_MODEL.md` §2 — hasta ahora se declaraba pero nada la escribía),
   - dado que `contract.customer_id` ya vincula al contrato con ese `Customer`, la identidad queda recuperable sin volver a llamar a n8n.
2. **Antes** de que cualquier `WorkflowDefinition` (sea `SUPPORT_INTERNET`, `BILLING_BALANCE`, o el que sea) entre a un `WaitingStep` que pida cédula/identidad, el motor debe chequear primero: ¿`conversation.customer_id IS NOT NULL`? Si sí:
   - se resuelve el `contract` activo desde la tabla `contract` directamente (sin llamar al webhook `VALIDATE_CLIENT` de n8n, sin generar ningún `WaitingStep` ni pregunta al cliente),
   - se puebla `case.context.data.client`/`contract` con esos datos,
   - el workflow continúa al siguiente estado como si el paso ya se hubiera completado.
3. Esto vale **dentro de la conversación actual**, no entre conversaciones distintas del mismo cliente en otro momento — reidentificar en una conversación nueva sigue siendo válido (una conversación puede expirar y el cliente volver días después; ver `02_STATE_MACHINE.md` §8).
4. `CHECK_BALANCE` **sí** se sigue ejecutando fresco cada vez que un workflow lo necesita (el saldo cambia; la identidad no) — esta regla es solo para no repetir la validación de identidad, no para cachear datos que legítimamente pueden cambiar.

**Bug relacionado a vigilar por separado**: si el `pendingQuestion` que ve el cliente al pedir la cédula es un texto genérico compartido entre `SUPPORT_INTERNET` y `BILLING_BALANCE` (en vez de uno específico por workflow, como ya permite el tipo `WaitingStep` de §13), puede aparecer una respuesta que mezcla temas (ej. preguntar de "saldo" en medio de un caso de soporte de internet). Cada `WorkflowDefinition` debe declarar su propio texto de `pendingQuestion` para el paso `VALIDATE_CLIENT`, aunque la acción de n8n subyacente sea la misma acción compartida (`04_N8N_WORKFLOW_SPEC.md` §6.1) — compartir la acción no significa compartir el texto que ve el cliente.

## 15. `BILLING_BALANCE` — diagrama y plantillas (dos ramas obligatoriamente distintas)

Nunca se documentó explícitamente este workflow más allá de "reutiliza `CHECK_BALANCE`/`RECORD_PAYMENT`" — eso dejó a criterio de la implementación cómo ramificar la respuesta, y terminó en una sola plantilla genérica reusada para los dos casos (con y sin deuda), lo cual no tiene sentido de negocio. Se formaliza así:

```mermaid
stateDiagram-v2
    [*] --> VALIDATE_CLIENT: entrada por intent=billing.balance
    VALIDATE_CLIENT --> CHECK_BALANCE: cliente validado (o identidad ya conocida, §14)
    CHECK_BALANCE --> RESPOND_NO_DEBT: hasDebt=false
    RESPOND_NO_DEBT --> [*]: COMPLETED
    CHECK_BALANCE --> RESPOND_DEBT_WITH_OPTIONS: hasDebt=true
    RESPOND_DEBT_WITH_OPTIONS --> [*]: ESCALATED (Facturación)

    [*] --> RESPOND_PAYMENT_METHODS: entrada por intent=billing.payment_methods (pide cuentas para depositar/transferir)
    RESPOND_PAYMENT_METHODS --> WAITING_USER_RECEIPT: entrega cuentas autorizadas sin exigir cédula

    [*] --> RECORD_PAYMENT: entrada directa por intent=billing.record_payment con comprobante visual
    RECORD_PAYMENT --> [*]: COMPLETED (pago registrado) / ESCALATE (datos del comprobante incompletos, §13)
```

**Reglas duras de plantillas y veracidad de negocio:**
- `RESPOND_NO_DEBT` (hasDebt=false): confirma que no hay saldo pendiente. **Nunca** menciona comprobantes, pagos, ni invita a enviar nada — no hay nada que conciliar.
- `RESPOND_DEBT_WITH_OPTIONS` (hasDebt=true): muestra el monto exacto (obligatorio, `06_AI_PROMPTS.md` §4) y deriva automáticamente a **Facturación** (`ESCALATED`, `BILLING_DEBT_ESCALATED`) para que un asesor gestione el pago o aclaración del cliente.
- `RESPOND_PAYMENT_METHODS`: entrega de forma directa y clara las cuentas bancarias corrientes autorizadas (Banco Pichincha, Banco Guayaquil, Produbanco) para realizar el depósito o transferencia, sin forzar al cliente a ingresar su cédula, y dejándolo en espera del comprobante.
- **Prohibición estricta de falsa confirmación de pago**: Si el cliente reporta haber pagado pero no envía imagen o documento de comprobante (`visualReceipt === false`), el sistema **nunca** afirma que el pago ha sido recibido ni que se está verificando. En su lugar, solicita amablemente la foto o comprobante para poder registrarlo.
- **Validación humana obligatoria para comprobantes visuales (Opción A)**: Todo comprobante visual adjunto (imagen o documento, incluso cuando el OCR extrae cédula + monto + referencia completos) se deriva siempre a **Facturación/Cartera** (`PAYMENT_RECEIPT_ESCALATED`, `payment.status = "PENDING"`) sin ejecutar `RECORD_PAYMENT` automático y nunca puede ser interceptado por `CLOSING_ACKNOWLEDGMENT`.
- **Cierre limpio de conversación al completar automáticamente por IA**: Cuando `AdvanceCaseUseCase` finaliza un caso en `COMPLETED` (p. ej. `RESPOND_NO_DEBT` o `RESPOND_DEBT_WITH_OPTIONS`) y no existe otro caso vivo en la conversación, además de limpiar `active_case_id = null`, actualiza `conversation.status = "resolved"` y reinicia `unreadCount = 0` para evitar conversaciones huérfanas en `ABIERTA` + `Sin caso activo`. Si el cliente vuelve a escribir una consulta real o comprobante, `reopenIfClosed` reabre la conversación automáticamente.

Tres entradas posibles al mismo `workflow_type` (`billing.balance`, `billing.payment_methods`, `billing.record_payment`) son válidas y están en el catálogo de intents (`06_AI_PROMPTS.md` §2) — el motor decide el estado inicial según cuál disparó el caso.

## 15. Despacho Progresivo por Capacidad Concurrente (Paced FIFO Dispatch / Concurrency Cap)

Cuando los casos escalan a atención humana (`status = 'ESCALATED'`) sin disponibilidad inmediata de asesores, entran en una cola FIFO estructurada. Para evitar tanto el **volcado masivo / estampida** (saturar al primer agente que inicia turno) como la **parálisis por quórum** (retrasar atención esperando múltiples agentes), el sistema implementa **despacho progresivo por capacidad**:

1. **Cupo Máximo Concurrente (`department.max_concurrent_cases`, default: 6):**
   * Configurable por departamento desde el panel de administración.
   * `AutoAssignAgentService` excluye a cualquier asesor que ya tenga $\ge$ su límite de casos en `HUMAN_ACTIVE`.
2. **Drenaje Reactivo (Event-Driven):**
   * Al conectarse un asesor vía SSE o activar su disponibilidad (`PATCH /api/auth/availability`), `DrainDepartmentQueueService` calcula los slots libres del asesor (`max_concurrent_cases - activeCases`) y extrae los casos más antiguos de la cola hasta completar su capacidad.
   * Al completarse o cancelarse un caso humano (`CompleteCaseUseCase` / `CancelCaseUseCase`), el asesor libera 1 slot y se drena de inmediato el siguiente caso en cola del departamento.
3. **Concurrencia Segura y Tolerancia a Fallos:**
   * La extracción de casos pendientes en PostgreSQL se ejecuta con `FOR UPDATE OF e SKIP LOCKED`, garantizando que múltiples conexiones o workers paralelos jamás asignen el mismo caso por condición de carrera.

## 16. Guardarraíles de Transferencia y Disponibilidad Estricta de Asesores

1. **Prohibición de Asignación Forzada a Asesores Desconectados:**
   * La auto-asignación por menor carga (`AutoAssignAgentService`) exige estrictamente que el agente esté activo y con turno abierto (`active === true && autoAssignEnabled === true`), además de contar con cupo disponible por debajo de `department.max_concurrent_cases`.
   * Se prohíbe el mecanismo de fallback forzado hacia agentes desconectados (`fallbackToAnyActive = false`). Si ningún asesor del departamento destino tiene el turno abierto al momento de la transferencia, el caso permanece encolado de forma segura en `ESCALATED` con escalación en `PENDING` para ser asignado en cuanto un agente inicie turno o sea reclamado conscientemente.
2. **Separación de Responsabilidad en Transferencias:**
   * Si un caso es transferido automáticamente a un área sin agente específico, el mensaje de sistema indica exclusivamente la derivación departamental realizada por el operador actuante. La auto-asignación posterior genera su propio evento de sistema `HUMAN_ASSIGNED`, preservando la autoría real y evitando atribuciones falsas de derivación directa.
3. **Transferencia Directa vs Auto-Asignación y Visibilidad Departamental:**
   * **Transferencia dentro del propio departamento**: Un asesor o líder puede transferir manualmente de forma directa (`toAgentId`) a cualquier compañero de su mismo departamento, esté activo o no (ej. reasignación interna de cartera o casos asignados a usuarios inactivos). El backend permite la asignación siempre que el agente exista en el catálogo.
   * **Transferencia hacia departamentos externos**: Al transferir hacia otra área, la interfaz restringe la lista de selección manual únicamente a los agentes activos con turno de asignación automática abierto (`active !== false && autoAssignEnabled === true`), impidiendo derivar casos manualmente a personal desconectado de otras áreas.
   * **Auto-asignación inter-departamental**: Si no se selecciona un agente puntual ("Auto-asignar automáticamente (menor carga)"), el backend evalúa únicamente al personal en turno del área destino; si ninguno está disponible, el caso queda encolado como `ESCALATED` / `PENDING` a la espera de que alguien abra turno o lo reclame.





