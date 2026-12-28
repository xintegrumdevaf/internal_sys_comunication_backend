import { createRagRouter } from "../modules/ai/presentation/rag.router";
import { RagDocumentRepositoryPg } from "../modules/ai/infrastructure/postgres/rag-document.repository.pg";
import { PgVectorStoreAdapter } from "../modules/ai/infrastructure/postgres/pg-vector-store.adapter";
import { OllamaEmbeddingAdapter } from "../modules/ai/infrastructure/ollama/ollama-embedding.adapter";
import { GeminiEmbeddingAdapter } from "../modules/ai/infrastructure/gemini/gemini-embedding.adapter";
import { RagService } from "../modules/ai/application/services/rag.service";
import path from "node:path";
import { randomUUID } from "node:crypto";
import express, { type Express } from "express";
import type { Pool } from "pg";
import type Redis from "ioredis";
import { env, type Env } from "../../shared/config/env";
import { createPostgresPool } from "../../shared/db/pool";
import { createRedisClient } from "../../shared/queue/redis";
import { createLogger, type Logger } from "../../shared/logging/logger";
import { createRequestLogger } from "../../shared/http/middlewares/request-logger.middleware";
import { createErrorHandler } from "../../shared/http/middlewares/error-handler.middleware";
import { createCors } from "../../shared/http/middlewares/cors.middleware";
import { createHealthRouter } from "../../shared/http/health.router";
import { createMetricsMiddleware } from "../../shared/monitoring/metrics.middleware";
import { createMetricsRouter } from "../../shared/monitoring/metrics.router";

import { AuditRepositoryPg } from "../modules/audit/infrastructure/postgres/audit.repository.pg";
import { ListAuditEventsUseCase } from "../modules/audit/application/use-cases/list-audit-events.use-case";
import { GetAuditStatsUseCase } from "../modules/audit/application/use-cases/get-audit-stats.use-case";
import { ListAgentSessionsUseCase } from "../modules/audit/application/use-cases/list-agent-sessions.use-case";
import { createAuditRouter } from "../modules/audit/presentation/audit.router";

import { MessageTemplateRepositoryPg } from "../modules/message-templates/infrastructure/postgres/message-template.repository.pg";
import { MetaTemplatesGatewayHttp } from "../modules/message-templates/infrastructure/meta/meta-templates-gateway.http";
import { ZernioTemplatesGatewayHttp } from "../modules/message-templates/infrastructure/zernio/zernio-templates-gateway.http";
import { DynamicTemplatesGateway } from "../modules/message-templates/infrastructure/dynamic-templates-gateway";
import type { MetaTemplatesGatewayPort } from "../modules/message-templates/application/ports/meta-templates-gateway.port";
import { CreateMessageTemplateUseCase } from "../modules/message-templates/application/use-cases/create-message-template.use-case";
import { ListMessageTemplatesUseCase } from "../modules/message-templates/application/use-cases/list-message-templates.use-case";
import { DeleteMessageTemplateUseCase } from "../modules/message-templates/application/use-cases/delete-message-template.use-case";
import { SyncTemplateStatusUseCase } from "../modules/message-templates/application/use-cases/sync-template-status.use-case";
import { SyncRemoteTemplatesUseCase } from "../modules/message-templates/application/use-cases/sync-remote-templates.use-case";
import { createMessageTemplatesRouter } from "../modules/message-templates/presentation/message-templates.router";

import { QuickReplyRepositoryPg } from "../modules/quick-replies/infrastructure/postgres/quick-reply.repository.pg";
import { QuickReplyCatalogService } from "../modules/quick-replies/application/services/quick-reply-catalog.service";
import { CreateQuickReplyUseCase } from "../modules/quick-replies/application/use-cases/create-quick-reply.use-case";
import { UpdateQuickReplyUseCase } from "../modules/quick-replies/application/use-cases/update-quick-reply.use-case";
import { DeleteQuickReplyUseCase } from "../modules/quick-replies/application/use-cases/delete-quick-reply.use-case";
import { ListQuickRepliesUseCase } from "../modules/quick-replies/application/use-cases/list-quick-replies.use-case";
import { ResolveQuickReplyUseCase } from "../modules/quick-replies/application/use-cases/resolve-quick-reply.use-case";
import { RefineQuickReplyToneUseCase } from "../modules/quick-replies/application/use-cases/refine-quick-reply-tone.use-case";
import { createQuickRepliesRouter } from "../modules/quick-replies/presentation/quick-replies.router";

import { TagRepositoryPg } from "../modules/tags/infrastructure/postgres/tag.repository.pg";
import { ListTagsUseCase } from "../modules/tags/application/use-cases/list-tags.use-case";
import { CreateTagUseCase } from "../modules/tags/application/use-cases/create-tag.use-case";
import { UpdateTagUseCase } from "../modules/tags/application/use-cases/update-tag.use-case";
import { DeleteTagUseCase } from "../modules/tags/application/use-cases/delete-tag.use-case";
import { createTagsRouter } from "../modules/tags/presentation/tags.router";

import { ListCustomersUseCase } from "../modules/customers/application/use-cases/list-customers.use-case";
import { GetCustomerUseCase } from "../modules/customers/application/use-cases/get-customer.use-case";
import { CreateCustomerUseCase } from "../modules/customers/application/use-cases/create-customer.use-case";
import { UpdateCustomerUseCase } from "../modules/customers/application/use-cases/update-customer.use-case";
import { DeleteCustomerUseCase } from "../modules/customers/application/use-cases/delete-customer.use-case";
import { SyncCustomerIspUseCase } from "../modules/customers/application/use-cases/sync-customer-isp.use-case";
import { OpenOrCreateCustomerConversationUseCase } from "../modules/customers/application/use-cases/open-or-create-conversation.use-case";
import { createCustomersRouter } from "../modules/customers/presentation/customers.router";

import { ConversationRepositoryPg } from "../modules/conversations/infrastructure/postgres/conversation.repository.pg";
import { MessageRepositoryPg } from "../modules/conversations/infrastructure/postgres/message.repository.pg";
import { WhatsAppSenderHttp } from "../modules/conversations/infrastructure/whatsapp/whatsapp-sender.http";
import { ZernioSenderHttp } from "../modules/conversations/infrastructure/zernio/zernio-sender.http";
import { DynamicWhatsAppSender } from "../modules/conversations/infrastructure/dynamic-whatsapp-sender";
import { ReceiveInboundMessageUseCase } from "../modules/conversations/application/use-cases/receive-inbound-message.use-case";
import { ReceiveInboundEditUseCase } from "../modules/conversations/application/use-cases/receive-inbound-edit.use-case";
import { ListConversationsUseCase } from "../modules/conversations/application/use-cases/list-conversations.use-case";
import { SearchConversationsUseCase } from "../modules/conversations/application/use-cases/search-conversations.use-case";
import { ListMessagesUseCase } from "../modules/conversations/application/use-cases/list-messages.use-case";
import { MarkConversationAsReadUseCase } from "../modules/conversations/application/use-cases/mark-conversation-as-read.use-case";
import { ReplyAsHumanUseCase } from "../modules/conversations/application/use-cases/reply-as-human.use-case";
import { createWhatsAppWebhookRouter } from "../modules/conversations/presentation/whatsapp-webhook.router";
import { createZernioWebhookRouter } from "../modules/conversations/presentation/zernio-webhook.router";
import { createConversationsRouter } from "../modules/conversations/presentation/conversations.router";
import { ZernioHistoryGatewayHttp } from "../modules/conversations/infrastructure/zernio/zernio-history.gateway.http";
import { ZernioHistorySyncWorker } from "../modules/conversations/infrastructure/queue/zernio-history-sync.worker";
import { StartZernioHistorySyncUseCase } from "../modules/conversations/application/use-cases/start-zernio-history-sync.use-case";
import { GetZernioHistorySyncStatusUseCase } from "../modules/conversations/application/use-cases/get-zernio-history-sync-status.use-case";
import { createZernioHistorySyncRouter } from "../modules/conversations/presentation/zernio-history-sync.router";
import { LocalMediaStorageAdapter } from "../modules/conversations/infrastructure/storage/local-media-storage.adapter";
import type { MediaStoragePort } from "../modules/conversations/application/ports/media-storage.port";

import { CustomerRepositoryPg } from "../modules/customers/infrastructure/postgres/customer.repository.pg";
import { ContractRepositoryPg } from "../modules/customers/infrastructure/postgres/contract.repository.pg";
import { ConversationIdentityService } from "../modules/customers/application/services/conversation-identity.service";

import { DepartmentRepositoryPg } from "../modules/departments/infrastructure/postgres/department.repository.pg";
import { AgentRepositoryPg } from "../modules/departments/infrastructure/postgres/agent.repository.pg";
import { ListDepartmentsUseCase } from "../modules/departments/application/use-cases/list-departments.use-case";
import { ListAgentsUseCase } from "../modules/departments/application/use-cases/list-agents.use-case";
import { CreateAgentUseCase } from "../modules/departments/application/use-cases/create-agent.use-case";
import { UpdateAgentUseCase } from "../modules/departments/application/use-cases/update-agent.use-case";
import { DeactivateAgentUseCase } from "../modules/departments/application/use-cases/deactivate-agent.use-case";
import { ResetAgentPasswordUseCase } from "../modules/departments/application/use-cases/reset-agent-password.use-case";
import { createDepartmentsRouter } from "../modules/departments/presentation/departments.router";
import { createAgentsAdminRouter } from "../modules/departments/presentation/admin/agents.router";
import { CreateDepartmentUseCase } from "../modules/departments/application/use-cases/create-department.use-case";
import { UpdateDepartmentUseCase } from "../modules/departments/application/use-cases/update-department.use-case";
import { DeactivateDepartmentUseCase } from "../modules/departments/application/use-cases/deactivate-department.use-case";
import {
  AddDepartmentCaseUseCase,
  DeleteDepartmentCaseUseCase,
  ListDepartmentCasesUseCase,
} from "../modules/departments/application/use-cases/manage-department-cases.use-case";
import { DepartmentRoutingService } from "../modules/departments/application/services/department-routing.service";
import { createDepartmentsAdminRouter } from "../modules/departments/presentation/admin/departments.router";

import { SessionStoreRedis } from "../modules/auth/infrastructure/redis/session-store.repository.redis";
import { AgentSessionRepositoryPg } from "../modules/auth/infrastructure/postgres/agent-session.repository.pg";
import { SessionLifecycleService } from "../modules/auth/application/services/session-lifecycle.service";
import { LoginUseCase } from "../modules/auth/application/use-cases/login.use-case";
import { LogoutUseCase } from "../modules/auth/application/use-cases/logout.use-case";
import { ChangePasswordUseCase } from "../modules/auth/application/use-cases/change-password.use-case";
import { UpdateAgentAvailabilityUseCase } from "../modules/auth/application/use-cases/update-agent-availability.use-case";
import { createSessionMiddleware } from "../modules/auth/presentation/session.middleware";
import { createAuthRouter } from "../modules/auth/presentation/auth.router";

import { InboundBufferService } from "../modules/ingestion/application/services/inbound-buffer.service";

import { CaseRepositoryPg } from "../modules/cases/infrastructure/postgres/case.repository.pg";
import { WorkflowExecutionRepositoryPg } from "../modules/cases/infrastructure/postgres/workflow-execution.repository.pg";
import { N8nWorkflowRegistryRepositoryPg } from "../modules/cases/infrastructure/postgres/n8n-workflow-registry.repository.pg";
import { AiInterpretationAdapter } from "../modules/cases/infrastructure/ai/ai-interpretation.adapter";
import { OllamaAdapter } from "../modules/ai/infrastructure/ollama/ollama-adapter";
import { GeminiAdapter } from "../modules/ai/infrastructure/gemini/gemini-adapter";
import { DynamicAiProvider } from "../modules/ai/infrastructure/dynamic/dynamic-ai-provider";
import { OpenAiCompatibleAdapter } from "../modules/ai/infrastructure/openai/openai-compatible-adapter";
import { AnthropicAdapter } from "../modules/ai/infrastructure/anthropic/anthropic-adapter";
import { DynamicEmbeddingProvider } from "../modules/ai/infrastructure/dynamic/dynamic-embedding-provider";
import { ComposeCustomerReplyUseCase } from "../modules/ai/application/use-cases/compose-customer-reply.use-case";
import { TranscribeAudioUseCase } from "../modules/ai/application/use-cases/transcribe-audio.use-case";
import { ExtractReceiptDataUseCase } from "../modules/ai/application/use-cases/extract-receipt-data.use-case";
import { PromptTemplateRepositoryPg } from "../modules/ai/infrastructure/postgres/prompt-template.repository.pg";
import { PromptResolverService } from "../modules/ai/application/services/prompt-resolver.service";
import { ListPromptsUseCase } from "../modules/ai/application/use-cases/list-prompts.use-case";
import { GetPromptUseCase } from "../modules/ai/application/use-cases/get-prompt.use-case";
import { SavePromptVersionUseCase } from "../modules/ai/application/use-cases/save-prompt-version.use-case";
import { PublishPromptVersionUseCase } from "../modules/ai/application/use-cases/publish-prompt-version.use-case";
import { RollbackPromptVersionUseCase } from "../modules/ai/application/use-cases/rollback-prompt-version.use-case";
import { SimulatePromptUseCase } from "../modules/ai/application/use-cases/simulate-prompt.use-case";
import { createPromptsRouter } from "../modules/ai/presentation/prompts.router";
import { N8nGatewayHttp } from "../modules/cases/infrastructure/n8n/n8n-gateway.http";
import { MikrotikDiagnosticAdapter } from "../modules/cases/infrastructure/diagnostic/mikrotik-diagnostic.adapter";
import { CompositeActionGateway } from "../modules/cases/infrastructure/gateways/composite-action-gateway";
import { WorkflowEngine } from "../modules/cases/application/engine/workflow-engine";
import { supportInternetWorkflow } from "../modules/cases/application/engine/definitions/support-internet.workflow";
import { createBillingBalanceWorkflow } from "../modules/cases/application/engine/definitions/billing-balance.workflow";
import { createGeneralInquiryWorkflow } from "../modules/cases/application/engine/definitions/general-inquiry.workflow";
import { createHomeRelocationWorkflow } from "../modules/cases/application/engine/definitions/home-relocation.workflow";
import {
  createSalesWorkflow,
  salesPackagesWorkflow,
} from "../modules/cases/application/engine/definitions/sales.workflow";
import { CrmBridgeHttp } from "../modules/crm-bridge/infrastructure/http/crm-bridge.http";
import { ReceiveCrmOutboundMessageUseCase } from "../modules/crm-bridge/application/use-cases/receive-crm-outbound-message.use-case";
import { ReceiveCrmDomainEventUseCase } from "../modules/crm-bridge/application/use-cases/receive-crm-domain-event.use-case";
import { createCrmWebhooksRouter } from "../modules/crm-bridge/presentation/crm-webhooks.router";
import { CoverageRepositoryPg } from "../modules/coverage/infrastructure/postgres/coverage.repository.pg";
import { KmlParserService } from "../modules/coverage/application/services/kml-parser.service";
import { CoverageService } from "../modules/coverage/application/services/coverage.service";
import { createCoverageRouter } from "../modules/coverage/presentation/coverage.router";
import { DepartmentResolverService } from "../modules/cases/application/services/department-resolver.service";
import { CaseArbitrationService } from "../modules/cases/application/services/case-arbitration.service";
import { ExpirationService } from "../modules/cases/application/services/expiration.service";
import { N8nWorkflowRegistryCache } from "../modules/cases/application/services/n8n-workflow-registry-cache.service";
import { AdvanceCaseUseCase } from "../modules/cases/application/use-cases/advance-case.use-case";
import { ProcessBufferedMessagesUseCase } from "../modules/cases/application/use-cases/process-buffered-messages.use-case";
import { CancelCaseUseCase } from "../modules/cases/application/use-cases/cancel-case.use-case";
import { ListN8nWorkflowsUseCase } from "../modules/cases/application/use-cases/list-n8n-workflows.use-case";
import { UpsertN8nWorkflowUseCase } from "../modules/cases/application/use-cases/upsert-n8n-workflow.use-case";
import { DeactivateN8nWorkflowUseCase } from "../modules/cases/application/use-cases/deactivate-n8n-workflow.use-case";
import { createN8nWorkflowsRouter } from "../modules/cases/presentation/admin/n8n-workflows.router";
import { ScheduleCaseUseCase } from "../modules/cases/application/use-cases/schedule-case.use-case";
import { SyncCaseBalanceUseCase } from "../modules/cases/application/use-cases/sync-case-balance.use-case";
import { SyncCaseDataUseCase } from "../modules/cases/application/use-cases/sync-case-data.use-case";
import { TriggerCaseDiagnosticUseCase } from "../modules/cases/application/use-cases/trigger-case-diagnostic.use-case";
import { ScheduledReminderNotifierService } from "../modules/cases/application/services/scheduled-reminder-notifier.service";
import { AiWaitingRescueService } from "../modules/cases/application/services/ai-waiting-rescue.service";
import { createCasesRouter } from "../modules/cases/presentation/cases.router";

import { EscalationRepositoryPg } from "../modules/escalation/infrastructure/postgres/escalation.repository.pg";
import { CaseSummaryBuilderService } from "../modules/escalation/application/services/case-summary-builder.service";
import { EscalationService } from "../modules/escalation/application/services/escalation.service";
import { AutoAssignAgentService } from "../modules/escalation/application/services/auto-assign-agent.service";
import { DrainDepartmentQueueService } from "../modules/escalation/application/services/drain-department-queue.service";
import { EscalatedQueueOverflowService } from "../modules/escalation/application/services/escalated-queue-overflow.service";
import { ClaimCaseUseCase } from "../modules/escalation/application/use-cases/claim-case.use-case";
import { AssignCaseUseCase } from "../modules/escalation/application/use-cases/assign-case.use-case";
import {
  DisableAutomationUseCase,
  ReactivateAutomationUseCase,
} from "../modules/escalation/application/use-cases/disable-automation.use-case";
import {
  GetCaseSummaryUseCase,
  ListEscalationsUseCase,
} from "../modules/escalation/application/use-cases/list-escalations.use-case";
import { createEscalationsRouter } from "../modules/escalation/presentation/escalations.router";
import { RealtimeBroadcaster } from "../modules/realtime/application/realtime-broadcaster";
import { createRealtimeRouter } from "../modules/realtime/presentation/realtime.router";
import { CompleteCaseUseCase } from "../modules/cases/application/use-cases/complete-case.use-case";
import { TransferCaseUseCase } from "../modules/cases/application/use-cases/transfer-case.use-case";
import { GetDashboardUseCase } from "../modules/cases/application/use-cases/get-dashboard.use-case";
import { TakeControlUseCase } from "../modules/conversations/application/use-cases/take-control.use-case";
import { DeriveConversationUseCase } from "../modules/conversations/application/use-cases/derive-conversation.use-case";

import { QualityReviewRepositoryPg } from "../modules/quality/infrastructure/postgres/quality-review.repository.pg";
import { EnqueueQualityReviewService } from "../modules/quality/application/services/enqueue-quality-review.service";
import { RunQualityAnalysisUseCase } from "../modules/quality/application/use-cases/run-quality-analysis.use-case";
import { RequestOnDemandReviewUseCase } from "../modules/quality/application/use-cases/request-on-demand-review.use-case";
import { ListQualityReviewsUseCase } from "../modules/quality/application/use-cases/list-quality-reviews.use-case";
import { GetQualityReviewUseCase } from "../modules/quality/application/use-cases/get-quality-review.use-case";
import { GetAgentQualityStatsUseCase } from "../modules/quality/application/use-cases/get-agent-quality-stats.use-case";
import { GetQualityScoreEvolutionUseCase } from "../modules/quality/application/use-cases/get-quality-score-evolution.use-case";
import { AddCoachingNoteUseCase } from "../modules/quality/application/use-cases/add-coaching-note.use-case";
import { MarkReviewReviewedUseCase } from "../modules/quality/application/use-cases/mark-review-reviewed.use-case";
import { BatchEnqueueQualityReviewsUseCase } from "../modules/quality/application/use-cases/batch-enqueue-quality-reviews.use-case";
import { resolveQualityDepartmentScope } from "../modules/quality/application/quality-auth";
import { createQualityRouter } from "../modules/quality/presentation/quality.router";
import { QualityCopilotRepositoryPg } from "../modules/quality/infrastructure/postgres/quality-copilot.repository.pg";
import { QueryQualityCopilotUseCase } from "../modules/quality/application/use-cases/query-quality-copilot.use-case";

import { PostgresInternalThreadRepository } from "../modules/internal_chat/infrastructure/postgres/postgres-internal-thread.repository";
import { PostgresInternalMessageRepository } from "../modules/internal_chat/infrastructure/postgres/postgres-internal-message.repository";
import { GetOrCreateDirectThreadUseCase } from "../modules/internal_chat/application/use-cases/get-or-create-direct-thread.use-case";
import { ListThreadsUseCase } from "../modules/internal_chat/application/use-cases/list-threads.use-case";
import { ListMessagesUseCase as ListInternalMessagesUseCase } from "../modules/internal_chat/application/use-cases/list-messages.use-case";
import { SendInternalMessageUseCase } from "../modules/internal_chat/application/use-cases/send-internal-message.use-case";
import { MarkThreadAsReadUseCase } from "../modules/internal_chat/application/use-cases/mark-thread-as-read.use-case";
import { createInternalChatRouter } from "../modules/internal_chat/presentation/internal-chat.router";
import {
  CampaignRepositoryPg,
  CampaignRecipientRepositoryPg,
} from "../modules/campaigns/infrastructure/postgres/campaign.repository.pg";
import { CampaignFileParserService } from "../modules/campaigns/application/services/campaign-file-parser.service";
import { CampaignWorkerService } from "../modules/campaigns/infrastructure/queue/campaign-worker.service";
import { CreateCampaignUseCase } from "../modules/campaigns/application/use-cases/create-campaign.use-case";
import { ImportCampaignRecipientsUseCase } from "../modules/campaigns/application/use-cases/import-campaign-recipients.use-case";
import { StartCampaignUseCase } from "../modules/campaigns/application/use-cases/start-campaign.use-case";
import { ProcessCampaignBatchUseCase } from "../modules/campaigns/application/use-cases/process-campaign-batch.use-case";
import { SuspendCampaignUseCase } from "../modules/campaigns/application/use-cases/suspend-campaign.use-case";
import { ResumeCampaignUseCase } from "../modules/campaigns/application/use-cases/resume-campaign.use-case";
import { ListCampaignsUseCase } from "../modules/campaigns/application/use-cases/list-campaigns.use-case";
import { GetCampaignUseCase } from "../modules/campaigns/application/use-cases/get-campaign.use-case";
import { DeleteCampaignUseCase } from "../modules/campaigns/application/use-cases/delete-campaign.use-case";
import { createCampaignsRouter } from "../modules/campaigns/presentation/campaigns.router";

import { AnalyticsRepositoryPg } from "../modules/analytics/infrastructure/postgres/analytics.repository.pg";
import { GetAnalyticsOverviewUseCase } from "../modules/analytics/application/use-cases/get-analytics-overview.use-case";
import { GetCasesDistributionUseCase } from "../modules/analytics/application/use-cases/get-cases-distribution.use-case";
import { GetAIEfficiencyUseCase } from "../modules/analytics/application/use-cases/get-ai-efficiency.use-case";
import { GetAgentsPerformanceUseCase } from "../modules/analytics/application/use-cases/get-agents-performance.use-case";
import { GetInfrastructureAlertsUseCase } from "../modules/analytics/application/use-cases/get-infrastructure-alerts.use-case";
import { GetDepartmentsSummaryUseCase } from "../modules/analytics/application/use-cases/get-departments-summary.use-case";
import { ListAnalyticsCasesUseCase } from "../modules/analytics/application/use-cases/list-analytics-cases.use-case";
import { ListAnalyticsCustomersUseCase } from "../modules/analytics/application/use-cases/list-analytics-customers.use-case";
import { GetAnalyticsExportEstimateUseCase } from "../modules/analytics/application/use-cases/get-analytics-export-estimate.use-case";
import { ExportAnalyticsExcelUseCase } from "../modules/analytics/application/use-cases/export-analytics-excel.use-case";
import { GetAgentSessionsUseCase } from "../modules/analytics/application/use-cases/get-agent-sessions.use-case";
import { createAnalyticsRouter } from "../modules/analytics/presentation/analytics.router";

import { SystemSettingsRepositoryPg } from "../modules/settings/infrastructure/postgres/system-settings.repository.pg";
import { SystemSettingsService } from "../modules/settings/application/services/system-settings.service";
import { createSettingsRouter } from "../modules/settings/presentation/settings.router";

import { TelegramGatewayHttp } from "../modules/telegram/infrastructure/http/telegram-gateway.http";
import { TestTelegramConnectionUseCase } from "../modules/telegram/application/use-cases/test-telegram-connection.use-case";
import { SendTelegramAlertUseCase } from "../modules/telegram/application/use-cases/send-telegram-alert.use-case";
import { AlertCooldownCacheService } from "../modules/telegram/application/services/alert-cooldown-cache.service";
import { CheckSystemAlertsUseCase } from "../modules/telegram/application/use-cases/check-system-alerts.use-case";
import { TelegramAlertWatcherService } from "../modules/telegram/application/services/telegram-alert-watcher.service";
import { SendTelegramDigestUseCase } from "../modules/telegram/application/use-cases/send-telegram-digest.use-case";
import { TelegramDigestSchedulerService } from "../modules/telegram/application/services/telegram-digest-scheduler.service";
import { HandleTelegramWebhookUseCase } from "../modules/telegram/application/use-cases/handle-telegram-webhook.use-case";
import { AnswerTelegramCopilotQuestionUseCase } from "../modules/telegram/application/use-cases/answer-telegram-copilot-question.use-case";
import { TelegramAiCopilotAdapter } from "../modules/telegram/infrastructure/ai/telegram-ai-copilot.adapter";
import { createTelegramRouter } from "../modules/telegram/presentation/telegram.router";
import { createTelegramSnapshotRouter } from "../modules/telegram/presentation/telegram-snapshot.router";
import type { TelegramGatewayPort } from "../modules/telegram/application/ports/telegram-gateway.port";
import { SystemSettingsDriveFileSyncStore } from "../modules/telegram/infrastructure/postgres/system-settings-drive-file-sync.store";
import { ReportDriveFileSyncUseCase } from "../modules/telegram/application/use-cases/report-drive-file-sync.use-case";
import { createDriveSyncIntegrationRouter } from "../modules/telegram/presentation/drive-sync-integration.router";

/**
 * Composition root unico del sistema (AGENTS.md - convenciones tecnicas).
 * Aqui, y solo aqui, se instancian adapters de infraestructura y se
 * cablean con los casos de uso/routers de cada modulo.
 * Ningun otro archivo debe construir un Pool/Redis/Router por su cuenta.
 */
export type Container = {
  env: Env;
  app: Express;
  pgPool: Pool;
  redisClient: Redis;
  logger: Logger;
  inboundBuffer: InboundBufferService;
  cancelCase: CancelCaseUseCase;
  expirationService: ExpirationService;
  quickReplyCatalogService?: QuickReplyCatalogService;
  systemSettingsService: SystemSettingsService;
  coverageService: CoverageService;
  telegramGateway?: TelegramGatewayPort;
  testTelegramConnection?: TestTelegramConnectionUseCase;
  sendTelegramAlert?: SendTelegramAlertUseCase;
  checkSystemAlerts?: CheckSystemAlertsUseCase;
  telegramAlertWatcher?: TelegramAlertWatcherService;
  sendTelegramDigest?: SendTelegramDigestUseCase;
  telegramDigestScheduler?: TelegramDigestSchedulerService;
  handleTelegramWebhook?: HandleTelegramWebhookUseCase;
  answerTelegramCopilotQuestion?: AnswerTelegramCopilotQuestionUseCase;
  shutdown: () => Promise<void>;
};

export function createContainer(): Container {
  const logger = createLogger(env);
  const pgPool = createPostgresPool(env);
  const redisClient = createRedisClient(env);

  // Loggers hijos por modulo (AGENTS.md: correlationId end-to-end, cada linea
  // se puede filtrar por `module` ademas de por `correlationId`).
  const conversationsLogger = logger.child({ module: "conversations" });
  const ingestionLogger = logger.child({ module: "ingestion" });
  const casesLogger = logger.child({ module: "cases" });
  const escalationLogger = logger.child({ module: "escalation" });

  // --- Repositorios (infrastructure) ---
  const auditRepo = new AuditRepositoryPg(pgPool);
  const conversationRepo = new ConversationRepositoryPg(pgPool);
  const messageRepo = new MessageRepositoryPg(pgPool);
  const customerRepo = new CustomerRepositoryPg(pgPool);
  const contractRepo = new ContractRepositoryPg(pgPool);
  const conversationIdentity = new ConversationIdentityService(
    conversationRepo,
    customerRepo,
    contractRepo,
  );
  const departmentRepo = new DepartmentRepositoryPg(pgPool);
  const departmentRoutingService = new DepartmentRoutingService(
    departmentRepo,
    logger.child({ module: "departments" }),
  );
  void departmentRoutingService.loadCache().catch((err) => {
    logger.warn({ err }, "Error al precargar caché de enrutamiento de departamentos");
  });
  const agentRepo = new AgentRepositoryPg(pgPool);

  // --- Configuración Dinámica de Canales e IA (Sin redespliegues) ---
  const systemSettingsRepo = new SystemSettingsRepositoryPg(pgPool);
  const systemSettingsService = new SystemSettingsService(
    systemSettingsRepo,
    env,
    logger.child({ module: "settings" }),
    departmentRepo,
    agentRepo,
  );

  const metaSender = new WhatsAppSenderHttp(env, conversationsLogger, systemSettingsService);
  // No inyectamos fallbackSender (metaSender) para evitar falsos positivos cuando
  // la API de Meta está bloqueada o inactiva y Zernio es el proveedor configurado.
  const zernioSender = new ZernioSenderHttp(env, conversationsLogger, undefined, systemSettingsService, redisClient);
  void zernioSender.preloadRecentConversations().catch(() => {});
  const whatsappSender = new DynamicWhatsAppSender(systemSettingsService, metaSender, zernioSender);
  const mediaStorage: MediaStoragePort = new LocalMediaStorageAdapter({
    env,
    logger: conversationsLogger,
    settingsService: systemSettingsService,
  });

  const sessionStore = new SessionStoreRedis(redisClient);
  const caseRepo = new CaseRepositoryPg(pgPool);
  const workflowExecutionRepo = new WorkflowExecutionRepositoryPg(pgPool);
  const n8nWorkflowRegistryRepo = new N8nWorkflowRegistryRepositoryPg(pgPool);
  const escalationRepo = new EscalationRepositoryPg(pgPool);
  const messageTemplateRepo = new MessageTemplateRepositoryPg(pgPool);
  const templatesLogger = logger.child({ module: "message-templates" });
  const metaTemplatesGateway: MetaTemplatesGatewayPort = new DynamicTemplatesGateway(
    systemSettingsService,
    new MetaTemplatesGatewayHttp(env, templatesLogger),
    new ZernioTemplatesGatewayHttp(env, templatesLogger, systemSettingsService),
  );

  // --- Campañas (Campaigns) ---
  const campaignRepo = new CampaignRepositoryPg(pgPool);
  const campaignRecipientRepo = new CampaignRecipientRepositoryPg(pgPool);
  const campaignFileParser = new CampaignFileParserService();

  // --- Respuestas Rápidas (Quick Replies estilo Whaticket) ---
  const quickReplyRepo = new QuickReplyRepositoryPg(pgPool);
  const quickReplyCatalogService = new QuickReplyCatalogService(
    quickReplyRepo,
    logger.child({ module: "quick-replies" }),
  );
  void quickReplyCatalogService.loadCache().catch((err) => {
    logger.warn({ err }, "Error al precargar caché de respuestas rápidas");
  });
  const createQuickReply = new CreateQuickReplyUseCase({
    quickReplyRepo,
    departmentRepo,
    catalogService: quickReplyCatalogService,
  });
  const updateQuickReply = new UpdateQuickReplyUseCase({
    quickReplyRepo,
    departmentRepo,
    catalogService: quickReplyCatalogService,
  });
  const deleteQuickReply = new DeleteQuickReplyUseCase({
    quickReplyRepo,
    catalogService: quickReplyCatalogService,
  });
  const listQuickReplies = new ListQuickRepliesUseCase(quickReplyRepo);
  const resolveQuickReply = new ResolveQuickReplyUseCase({
    catalogService: quickReplyCatalogService,
    conversationRepo,
    customerRepo,
  });

  // --- Catalogo de n8n + gateway HTTP real (Etapa 3) ---
  // --- Catalogo de n8n + gateway directo de diagnostico + gateway compuesto ---
  const n8nWorkflowRegistryCache = new N8nWorkflowRegistryCache(n8nWorkflowRegistryRepo);
  const n8nGateway = new N8nGatewayHttp(n8nWorkflowRegistryCache, env.API_INTERNAL_KEY, casesLogger);
  const diagnosticGateway = new MikrotikDiagnosticAdapter({
    baseUrl: env.MIKROTIK_SERVICE_URL,
    timeoutMs: env.MIKROTIK_DIAGNOSTIC_TIMEOUT_MS,
    logger: casesLogger,
  });
  const actionGateway = new CompositeActionGateway({
    n8nGateway,
    diagnosticGateway,
  });

  // --- AI (Etapa 5) + Dynamic Prompts + Dynamic Provider ---
  const aiLogger = logger.child({ module: "ai" });
  const promptTemplateRepo = new PromptTemplateRepositoryPg(pgPool);
  const promptResolver = new PromptResolverService(promptTemplateRepo, aiLogger);

  const geminiProvider = new GeminiAdapter(
    {
      apiKey: env.GEMINI_API_KEY || "",
      model: env.GEMINI_MODEL || "gemini-2.5-flash",
      timeoutMs: env.AI_CALL_TIMEOUT_MS,
      qualityTimeoutMs: env.AI_QUALITY_TIMEOUT_MS,
    },
    aiLogger,
    departmentRoutingService,
    promptResolver,
    systemSettingsService,
    mediaStorage,
  );
  const ollamaProvider = new OllamaAdapter(
    {
      baseUrl: env.OLLAMA_BASE_URL,
      model: env.OLLAMA_MODEL,
      timeoutMs: env.AI_CALL_TIMEOUT_MS,
      qualityTimeoutMs: env.AI_QUALITY_TIMEOUT_MS,
    },
    aiLogger,
    departmentRoutingService,
    promptResolver,
    systemSettingsService,
  );
  const aiProvider = new DynamicAiProvider(systemSettingsService, geminiProvider, ollamaProvider, {
    openai: new OpenAiCompatibleAdapter("openai", systemSettingsService, logger),
    openrouter: new OpenAiCompatibleAdapter("openrouter", systemSettingsService, logger),
    groq: new OpenAiCompatibleAdapter("groq", systemSettingsService, logger),
    deepseek: new OpenAiCompatibleAdapter("deepseek", systemSettingsService, logger),
    local_openai: new OpenAiCompatibleAdapter("local_openai", systemSettingsService, logger),
    anthropic: new AnthropicAdapter(systemSettingsService, logger),
  });
  const interpretationProvider = new AiInterpretationAdapter(aiProvider, aiLogger);
  const composeReply = new ComposeCustomerReplyUseCase(aiProvider);
  const transcribeAudio = new TranscribeAudioUseCase(aiProvider);
  const extractReceiptData = new ExtractReceiptDataUseCase(aiProvider);
  const refineQuickReplyTone = new RefineQuickReplyToneUseCase({ aiProvider });

  const listPrompts = new ListPromptsUseCase(promptTemplateRepo);
  const getPrompt = new GetPromptUseCase(promptTemplateRepo);
  const savePromptVersion = new SavePromptVersionUseCase(promptTemplateRepo, promptResolver);
  const publishPromptVersion = new PublishPromptVersionUseCase(promptTemplateRepo, promptResolver);
  const rollbackPromptVersion = new RollbackPromptVersionUseCase(promptTemplateRepo, promptResolver);
  const simulatePrompt = new SimulatePromptUseCase(promptTemplateRepo, aiProvider);

  // --- RAG (Módulo de Conocimiento Vectorial Nativo) ---
  const ragDocumentRepo = new RagDocumentRepositoryPg(pgPool);
  const vectorStore = new PgVectorStoreAdapter(pgPool);
  const geminiEmbedding = new GeminiEmbeddingAdapter(
    {
      apiKey: env.GEMINI_API_KEY || "",
      model: env.GEMINI_EMBEDDING_MODEL || "text-embedding-004",
      dimension: env.GEMINI_EMBEDDING_DIMENSION || 768,
    },
    aiLogger,
    systemSettingsService,
  );

  const ollamaEmbedding = new OllamaEmbeddingAdapter(
    {
      baseUrl: env.OLLAMA_BASE_URL,
      model: env.OLLAMA_EMBEDDING_MODEL || "qwen3-embedding:4b",
      dimension: env.OLLAMA_EMBEDDING_DIMENSION || 2560,
    },
    aiLogger,
    systemSettingsService,
  );

  const embeddingProvider = new DynamicEmbeddingProvider(
    systemSettingsService,
    geminiEmbedding,
    ollamaEmbedding,
  );

  const ragService = new RagService({
    documentRepository: ragDocumentRepo,
    vectorStore,
    embeddingProvider,
    chatModelUrl: env.OLLAMA_BASE_URL,
    chatModel: env.OLLAMA_MODEL,
    geminiApiKey: env.GEMINI_API_KEY || undefined,
    geminiModel: env.GEMINI_MODEL,
    aiTimeoutMs: env.AI_CALL_TIMEOUT_MS,
    logger: aiLogger,
    settingsService: systemSettingsService,
  });

  // --- Cobertura geográfica KML y Factibilidad Técnica ---
  const coverageRepo = new CoverageRepositoryPg(pgPool);
  const kmlParserService = new KmlParserService();
  const coverageService = new CoverageService(coverageRepo, kmlParserService);
  void coverageService.init().catch((err) => {
    logger.warn({ err }, "Inicialización de CoverageService falló al arrancar");
  });

  // --- Motor de workflow (Etapa 2 + RAG unificado + Cobertura de Ventas) ---
  const generalInquiryWorkflow = createGeneralInquiryWorkflow(ragService);
  const homeRelocationWorkflow = createHomeRelocationWorkflow(ragService);
  const salesWorkflow = createSalesWorkflow(ragService, coverageService);
  const billingBalanceWorkflow = createBillingBalanceWorkflow(ragService);
  const workflowEngine = new WorkflowEngine([
    supportInternetWorkflow,
    billingBalanceWorkflow,
    generalInquiryWorkflow,
    homeRelocationWorkflow,
    salesWorkflow,
    salesPackagesWorkflow,
  ]);
  const departmentResolver = new DepartmentResolverService(departmentRepo, departmentRoutingService);
  const arbitrationService = new CaseArbitrationService(caseRepo, casesLogger, departmentRoutingService);

  // --- Calidad (Etapa 10) — antes de complete/expiration que encolan reviews ---
  const qualityLogger = logger.child({ module: "quality" });
  const qualityRepo = new QualityReviewRepositoryPg(pgPool);
  const runQualityAnalysis = new RunQualityAnalysisUseCase({
    qualityRepo,
    messageRepo,
    aiProvider,
    logger: qualityLogger,
    chunkSize: env.QUALITY_ANALYSIS_CHUNK_SIZE,
  });
  const enqueueQualityReview = new EnqueueQualityReviewService({
    qualityRepo,
    messageRepo,
    runQualityAnalysis,
    logger: qualityLogger,
    qualityTimeoutMs: env.AI_QUALITY_TIMEOUT_MS,
    chunkSize: env.QUALITY_ANALYSIS_CHUNK_SIZE,
  });
  const expirationService = new ExpirationService(
    caseRepo,
    casesLogger,
    enqueueQualityReview,
    auditRepo,
    messageRepo,
  );
  const listQualityReviews = new ListQualityReviewsUseCase({ qualityRepo, agentRepo });
  const getQualityReview = new GetQualityReviewUseCase({ qualityRepo, agentRepo });
  const getAgentQualityStats = new GetAgentQualityStatsUseCase({ qualityRepo, agentRepo });
  const getQualityScoreEvolution = new GetQualityScoreEvolutionUseCase({ qualityRepo, agentRepo });
  const requestOnDemandReview = new RequestOnDemandReviewUseCase({
    qualityRepo,
    caseRepo,
    agentRepo,
    enqueueService: enqueueQualityReview,
  });
  const addCoachingNote = new AddCoachingNoteUseCase({ qualityRepo, agentRepo, auditRepo });
  const markReviewReviewed = new MarkReviewReviewedUseCase({ qualityRepo, agentRepo, auditRepo });
  const batchEnqueueQualityReviews = new BatchEnqueueQualityReviewsUseCase({
    qualityRepo,
    agentRepo,
    enqueueService: enqueueQualityReview,
  });

  // --- Realtime (Etapa 7) — antes de use cases que emiten eventos ---
  const broadcaster = new RealtimeBroadcaster();

  // --- Message Templates ---
  const createMessageTemplate = new CreateMessageTemplateUseCase({
    templateRepo: messageTemplateRepo,
    metaGateway: metaTemplatesGateway,
  });
  const listMessageTemplates = new ListMessageTemplatesUseCase(messageTemplateRepo);
  const deleteMessageTemplate = new DeleteMessageTemplateUseCase({
    templateRepo: messageTemplateRepo,
    metaGateway: metaTemplatesGateway,
  });
  const syncTemplateStatus = new SyncTemplateStatusUseCase({
    templateRepo: messageTemplateRepo,
    metaGateway: metaTemplatesGateway,
    broadcaster,
  });
  const syncRemoteTemplates = new SyncRemoteTemplatesUseCase({
    templateRepo: messageTemplateRepo,
    metaGateway: metaTemplatesGateway,
    broadcaster,
  });

  // --- Chat interno staff (Etapa 11) ---
  const internalThreadRepo = new PostgresInternalThreadRepository(pgPool);
  const internalMessageRepo = new PostgresInternalMessageRepository(pgPool);
  const getOrCreateDirectThread = new GetOrCreateDirectThreadUseCase(internalThreadRepo, agentRepo);
  const listInternalThreads = new ListThreadsUseCase(internalThreadRepo);
  const listInternalMessages = new ListInternalMessagesUseCase(internalThreadRepo, internalMessageRepo);
  const sendInternalMessage = new SendInternalMessageUseCase(internalThreadRepo, internalMessageRepo, broadcaster);
  const markInternalThreadAsRead = new MarkThreadAsReadUseCase(internalThreadRepo, broadcaster);

  // --- Auditoría (Enterprise Audit System) ---
  const listAuditEvents = new ListAuditEventsUseCase(auditRepo, agentRepo);
  const getAuditStats = new GetAuditStatsUseCase(auditRepo, agentRepo);

  // --- Escalacion / triage (Etapa 6) ---
  const summaryBuilder = new CaseSummaryBuilderService();
  const autoAssignAgent = new AutoAssignAgentService({
    agentRepo,
    caseRepo,
    departmentRepo,
    broadcaster,
    maxActiveCasesPerAgent: env.AUTO_ASSIGN_MAX_ACTIVE_CASES_PER_AGENT,
  });
  const drainDepartmentQueue = new DrainDepartmentQueueService({
    agentRepo,
    departmentRepo,
    caseRepo,
    escalationRepo,
    conversationRepo,
    messageRepo,
    auditRepo,
    broadcaster,
    logger: escalationLogger,
    defaultMaxConcurrentCases: env.AUTO_ASSIGN_MAX_ACTIVE_CASES_PER_AGENT ?? 6,
  });
  const escalationService = new EscalationService({
    caseRepo,
    escalationRepo,
    workflowExecutionRepo,
    conversationRepo,
    departmentRepo,
    summaryBuilder,
    logger: escalationLogger,
    broadcaster,
    autoAssign: autoAssignAgent,
    auditRepo,
    messageRepo,
  });
  const claimCase = new ClaimCaseUseCase({
    caseRepo,
    escalationRepo,
    agentRepo,
    departmentRepo,
    auditRepo,
    logger: escalationLogger,
    conversationRepo,
    messageRepo,
    broadcaster,
  });
  const assignCase = new AssignCaseUseCase({
    caseRepo,
    escalationRepo,
    agentRepo,
    departmentRepo,
    auditRepo,
    logger: escalationLogger,
    messageRepo,
    broadcaster,
    conversationRepo,
    drainQueue: drainDepartmentQueue,
  });
  const disableAutomation = new DisableAutomationUseCase({
    caseRepo,
    agentRepo,
    departmentRepo,
    auditRepo,
    logger: escalationLogger,
  });
  const reactivateAutomation = new ReactivateAutomationUseCase({
    caseRepo,
    agentRepo,
    departmentRepo,
    conversationRepo,
    messageRepo,
    broadcaster,
    auditRepo,
    drainQueue: drainDepartmentQueue,
    logger: escalationLogger,
  });
  const getCaseSummary = new GetCaseSummaryUseCase({
    caseRepo,
    escalationRepo,
    workflowExecutionRepo,
    departmentRepo,
    summaryBuilder,
  });
  const listEscalations = new ListEscalationsUseCase({
    escalationRepo,
    agentRepo,
    departmentRepo,
  });

  // --- Puente bidireccional CRM Comercial (ADR-003) ---
  const crmLogger = logger.child({ module: "crm-bridge" });
  const crmBridge = new CrmBridgeHttp({
    crmBackendUrl: env.CRM_BACKEND_URL ?? "",
    webhookSecret: env.CRM_WEBHOOK_SECRET ?? "",
    internalApiKey: env.CRM_INTERNAL_API_KEY || env.API_INTERNAL_KEY,
    logger: crmLogger,
  });

  // --- Casos de uso (application) ---
  const advanceCase = new AdvanceCaseUseCase({
    caseRepo,
    workflowExecutionRepo,
    conversationRepo,
    engine: workflowEngine,
    gateway: actionGateway,
    logger: casesLogger,
    identity: conversationIdentity,
    escalationService,
    departmentResolver,
    auditRepo,
    messageRepo,
    broadcaster,
  });
  const processBufferedMessages = new ProcessBufferedMessagesUseCase({
    caseRepo,
    conversationRepo,
    messageRepo,
    whatsappSender,
    departmentResolver,
    routingService: departmentRoutingService,
    arbitrationService,
    interpretationProvider,
    engine: workflowEngine,
    advanceCase,
    composeReply,
    transcribeAudio,
    extractReceiptData,
    logger: casesLogger,
    identity: conversationIdentity,
    escalationService,
    broadcaster,
    expirationService,
    crmBridge,
    customerRepo,
  });
  const cancelCase = new CancelCaseUseCase({
    caseRepo,
    conversationRepo,
    auditRepo,
    messageRepo,
    broadcaster,
    logger: casesLogger,
    enqueueQualityReview,
    drainQueue: drainDepartmentQueue,
  });
  const completeCase = new CompleteCaseUseCase({
    caseRepo,
    conversationRepo,
    messageRepo,
    auditRepo,
    logger: casesLogger,
    broadcaster,
    agentRepo,
    departmentRepo,
    enqueueQualityReview,
    drainQueue: drainDepartmentQueue,
  });
  const scheduleCase = new ScheduleCaseUseCase({
    caseRepo,
    conversationRepo,
    messageRepo,
    agentRepo,
    auditRepo,
    logger: casesLogger,
    broadcaster,
    drainQueue: drainDepartmentQueue,
  });
  const scheduledReminderNotifier = new ScheduledReminderNotifierService({
    caseRepo,
    broadcaster,
    logger: casesLogger,
  });
  scheduledReminderNotifier.start();

  const escalatedQueueOverflow = new EscalatedQueueOverflowService({
    escalationRepo,
    caseRepo,
    conversationRepo,
    departmentRepo,
    agentRepo,
    autoAssign: autoAssignAgent,
    messageRepo,
    auditRepo,
    broadcaster,
    settingsService: systemSettingsService,
    logger: casesLogger,
    defaultMaxConcurrentCases: env.AUTO_ASSIGN_MAX_ACTIVE_CASES_PER_AGENT,
  });

  const aiWaitingRescue = new AiWaitingRescueService({
    caseRepo,
    conversationRepo,
    escalationService,
    departmentResolver,
    departmentRepo,
    agentRepo,
    auditRepo,
    messageRepo,
    broadcaster,
    settingsService: systemSettingsService,
    queueOverflowService: escalatedQueueOverflow,
    drainQueue: drainDepartmentQueue,
    logger: casesLogger,
  });
  aiWaitingRescue.start();

  const transferCase = new TransferCaseUseCase({
    caseRepo,
    departmentRepo,
    auditRepo,
    logger: casesLogger,
    autoAssign: autoAssignAgent,
    escalationRepo,
    drainQueue: drainDepartmentQueue,
    broadcaster,
    messageRepo,
    agentRepo,
    conversationRepo,
  });
  const syncCaseBalance = new SyncCaseBalanceUseCase({
    caseRepo,
    customerRepo,
    conversationRepo,
    actionGateway,
    broadcaster,
    logger: casesLogger,
  });
  const syncCaseData = new SyncCaseDataUseCase({
    caseRepo,
    customerRepo,
    contractRepo,
    conversationRepo,
    actionGateway,
    broadcaster,
    logger: casesLogger,
  });
  const triggerCaseDiagnostic = new TriggerCaseDiagnosticUseCase({
    caseRepo,
    contractRepo,
    conversationRepo,
    actionGateway,
    broadcaster,
    logger: casesLogger,
  });
  const getDashboard = new GetDashboardUseCase({
    caseRepo,
    agentRepo,
  });

  // --- Analíticas operativas y gerenciales (Admin / Managers) ---
  const analyticsRepo = new AnalyticsRepositoryPg(pgPool);
  const getAnalyticsOverview = new GetAnalyticsOverviewUseCase({ analyticsRepo, agentRepo });
  const getCasesDistribution = new GetCasesDistributionUseCase({ analyticsRepo, agentRepo });
  const getAIEfficiency = new GetAIEfficiencyUseCase({ analyticsRepo, agentRepo });
  const getAgentsPerformance = new GetAgentsPerformanceUseCase({
    analyticsRepo,
    agentRepo,
    maxCapacityThreshold: env.AUTO_ASSIGN_MAX_ACTIVE_CASES_PER_AGENT,
  });
  const getInfrastructureAlerts = new GetInfrastructureAlertsUseCase({ analyticsRepo, agentRepo });
  const getDepartmentsSummary = new GetDepartmentsSummaryUseCase({
    analyticsRepo,
    agentRepo,
    maxCapacityThreshold: env.AUTO_ASSIGN_MAX_ACTIVE_CASES_PER_AGENT,
  });
  const listAnalyticsCases = new ListAnalyticsCasesUseCase({ analyticsRepo, agentRepo });
  const listAnalyticsCustomers = new ListAnalyticsCustomersUseCase({ analyticsRepo, agentRepo });
  const getAnalyticsExportEstimate = new GetAnalyticsExportEstimateUseCase({
    analyticsRepo,
    agentRepo,
  });
  const exportAnalyticsExcel = new ExportAnalyticsExcelUseCase({
    analyticsRepo,
    agentRepo,
    departmentRepo,
    maxCapacityThreshold: env.AUTO_ASSIGN_MAX_ACTIVE_CASES_PER_AGENT,
  });
  const getAgentSessions = new GetAgentSessionsUseCase({ analyticsRepo, agentRepo });

  const inboundBuffer = new InboundBufferService(
    redisClient,
    async (conversationId, messageIds) => {
      // El correlationId de negocio post-debounce es el del batch (Etapa 9):
      // el webhook puede haber generado varios IDs inbound distintos; la unidad
      // de trabajo agrupa mensajes y traza con un id nuevo documentado aqui.
      const batchCorrelationId = randomUUID();
      ingestionLogger.info(
        {
          correlationId: batchCorrelationId,
          conversationId,
          messageIds,
          messageCount: messageIds.length,
        },
        "flush del buffer inbound: unidad de trabajo lista",
      );
      const messages = await messageRepo.findByIds(messageIds);
      await processBufferedMessages.execute({
        conversationId,
        correlationId: batchCorrelationId,
        messages,
      });
    },
    {
      debounceMs: env.MESSAGE_DEBOUNCE_MS,
      getDebounceMs: () => systemSettingsService.getMessageDebounceMs(),
    },
    ingestionLogger,
  );

  const receiveInboundMessage = new ReceiveInboundMessageUseCase({
    conversationRepo,
    messageRepo,
    redisClient,
    inboundBuffer,
    logger: conversationsLogger,
    broadcaster,
    mediaStorage,
    caseRepo,
    crmBridge,
  });
  const receiveInboundEdit = new ReceiveInboundEditUseCase({
    conversationRepo,
    messageRepo,
    redisClient,
    logger: conversationsLogger,
    inboundBuffer,
    broadcaster,
    caseRepo,
  });
  const listConversations = new ListConversationsUseCase(
    conversationRepo,
    messageRepo,
    caseRepo,
    agentRepo,
    departmentRepo,
  );
  const searchConversations = new SearchConversationsUseCase(
    conversationRepo,
    messageRepo,
    caseRepo,
    agentRepo,
    departmentRepo,
  );
  const listMessages = new ListMessagesUseCase(conversationRepo, messageRepo, caseRepo, agentRepo);
  const markAsRead = new MarkConversationAsReadUseCase(conversationRepo, broadcaster);
  const replyAsHuman = new ReplyAsHumanUseCase({
    conversationRepo,
    messageRepo,
    whatsappSender,
    auditRepo,
    logger: conversationsLogger,
    caseRepo,
    agentRepo,
    departmentRepo,
    mediaStorage,
    crmBridge,
  });
  const takeControl = new TakeControlUseCase({
    conversationRepo,
    caseRepo,
    claimCase,
    logger: conversationsLogger,
    broadcaster,
    agentRepo,
    messageRepo,
  });
  const deriveConversation = new DeriveConversationUseCase({
    conversationRepo,
    caseRepo,
    escalationService,
    escalationRepo,
    departmentRepo,
    agentRepo,
    messageRepo,
    broadcaster,
    logger: conversationsLogger,
  });
  const listDepartments = new ListDepartmentsUseCase(departmentRepo);
  const listAgents = new ListAgentsUseCase(agentRepo);
  const createAgent = new CreateAgentUseCase({ agentRepo, departmentRepo, auditRepo, logger });
  const updateAgent = new UpdateAgentUseCase({ agentRepo, departmentRepo, auditRepo, logger });
  const deactivateAgent = new DeactivateAgentUseCase({ agentRepo, auditRepo, logger });
  const resetAgentPassword = new ResetAgentPasswordUseCase({ agentRepo, auditRepo, logger });

  const createDepartment = new CreateDepartmentUseCase({
    departmentRepo,
    auditRepo,
    routingService: departmentRoutingService,
    logger,
  });
  const updateDepartment = new UpdateDepartmentUseCase({
    departmentRepo,
    auditRepo,
    routingService: departmentRoutingService,
    logger,
  });
  const deactivateDepartment = new DeactivateDepartmentUseCase({ departmentRepo, auditRepo, logger });
  const addDepartmentCase = new AddDepartmentCaseUseCase(departmentRepo, departmentRoutingService);
  const deleteDepartmentCase = new DeleteDepartmentCaseUseCase(departmentRepo, departmentRoutingService);
  const listDepartmentCases = new ListDepartmentCasesUseCase(departmentRepo);

  const login = new LoginUseCase({
    agentRepo,
    sessionStore,
    sessionTtlSeconds: env.SESSION_TTL_SECONDS,
    logger,
  });
  const logout = new LogoutUseCase(sessionStore);
  const changePassword = new ChangePasswordUseCase({ agentRepo, logger });
  const updateAvailability = new UpdateAgentAvailabilityUseCase({
    agentRepo,
    auditRepo,
    drainQueue: drainDepartmentQueue,
    logger,
  });
  const agentSessionRepo = new AgentSessionRepositoryPg(pgPool);
  const sessionLifecycle = new SessionLifecycleService({
    sessionRepo: agentSessionRepo,
    sessionStore,
    agentRepo,
    settingsService: systemSettingsService,
    broadcaster,
    auditRepo,
    logger: logger.child({ module: "auth-session" }),
  });
  sessionLifecycle.start();
  const listAgentSessions = new ListAgentSessionsUseCase(agentSessionRepo, agentRepo);

  const listN8nWorkflows = new ListN8nWorkflowsUseCase(n8nWorkflowRegistryRepo);
  const upsertN8nWorkflow = new UpsertN8nWorkflowUseCase({
    repo: n8nWorkflowRegistryRepo,
    cache: n8nWorkflowRegistryCache,
    logger: casesLogger,
    defaultTimeoutMs: env.N8N_CALL_TIMEOUT_MS,
    defaultMaxRetries: env.N8N_CALL_MAX_RETRIES,
  });
  const deactivateN8nWorkflow = new DeactivateN8nWorkflowUseCase({
    repo: n8nWorkflowRegistryRepo,
    cache: n8nWorkflowRegistryCache,
    logger: casesLogger,
  });

  const campaignsLogger = logger.child({ module: "campaigns" });
  const processCampaignBatch = new ProcessCampaignBatchUseCase(
    campaignRepo,
    campaignRecipientRepo,
    whatsappSender,
    campaignsLogger,
    messageTemplateRepo,
    conversationRepo,
    messageRepo,
    customerRepo,
  );
  const campaignWorker = new CampaignWorkerService(redisClient, processCampaignBatch, campaignsLogger);
  campaignWorker.startWorker();

  const createCampaign = new CreateCampaignUseCase(campaignRepo, messageTemplateRepo);
  const importCampaignRecipients = new ImportCampaignRecipientsUseCase(
    campaignRepo,
    campaignRecipientRepo,
    campaignFileParser,
  );
  const startCampaign = new StartCampaignUseCase(campaignRepo, campaignRecipientRepo, campaignWorker);
  const suspendCampaign = new SuspendCampaignUseCase(campaignRepo);
  const resumeCampaign = new ResumeCampaignUseCase(campaignRepo, campaignWorker);
  const listCampaigns = new ListCampaignsUseCase(campaignRepo);
  const getCampaign = new GetCampaignUseCase(
    campaignRepo,
    campaignRecipientRepo,
    undefined,
    messageTemplateRepo,
  );
  const deleteCampaign = new DeleteCampaignUseCase(campaignRepo);

  const tagRepo = new TagRepositoryPg(pgPool);
  const listTags = new ListTagsUseCase(tagRepo);
  const createTag = new CreateTagUseCase(tagRepo);
  const updateTag = new UpdateTagUseCase(tagRepo);
  const deleteTag = new DeleteTagUseCase(tagRepo);

  const listCustomers = new ListCustomersUseCase(customerRepo);
  const getCustomer = new GetCustomerUseCase(customerRepo);
  const createCustomer = new CreateCustomerUseCase(customerRepo, conversationRepo);
  const openOrCreateCustomerConversation = new OpenOrCreateCustomerConversationUseCase(customerRepo, conversationRepo);
  const updateCustomer = new UpdateCustomerUseCase(customerRepo);
  const deleteCustomer = new DeleteCustomerUseCase(customerRepo);
  const syncCustomerIsp = new SyncCustomerIspUseCase({
    customerRepo,
    contractRepo,
    tagRepo,
    actionGateway,
  });

  // --- Zernio Historical Sync (Worker + Use Cases) ---
  const zernioHistoryGateway = new ZernioHistoryGatewayHttp(env, conversationsLogger, systemSettingsService);
  const zernioHistorySyncWorker = new ZernioHistorySyncWorker(
    redisClient,
    zernioHistoryGateway,
    conversationRepo,
    messageRepo,
    conversationsLogger,
    mediaStorage,
  );
  zernioHistorySyncWorker.startWorker();

  const startZernioHistorySync = new StartZernioHistorySyncUseCase(
    redisClient,
    zernioHistoryGateway,
    zernioHistorySyncWorker,
    conversationsLogger,
  );
  const getZernioHistorySyncStatus = new GetZernioHistorySyncStatusUseCase(redisClient);

  // --- HTTP (presentation) ---
  const app = express();
  app.use(createCors(env.CORS_ALLOWED_ORIGINS, env.NODE_ENV, env.FRONTEND_URL));
  app.use(
    express.json({
      limit: "50mb",
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );
  app.use(createRequestLogger(logger));
  app.use(createMetricsMiddleware());
  app.use("/uploads", express.static(path.join(process.cwd(), "public", "uploads")));

  app.use(createMetricsRouter({ pgPool }));
  app.use(createHealthRouter({ pgPool, redisClient }));
  app.use(createWhatsAppWebhookRouter({ env, receiveInboundMessage, receiveInboundEdit, redisClient, syncTemplateStatus, settingsService: systemSettingsService }));
  app.use(
    createZernioWebhookRouter({
      env,
      receiveInboundMessage,
      redisClient,
      zernioSender,
      recipientRepo: campaignRecipientRepo,
      campaignRepo,
      messageRepo,
      broadcaster,
      conversationRepo,
      settingsService: systemSettingsService,
    }),
  );

  const receiveCrmOutboundMessage = new ReceiveCrmOutboundMessageUseCase({
    conversationRepo,
    messageRepo,
    whatsappSender,
    caseRepo,
    auditRepo,
    broadcaster,
    redisClient,
    logger: crmLogger,
  });
  const receiveCrmDomainEvent = new ReceiveCrmDomainEventUseCase({
    conversationRepo,
    caseRepo,
    auditRepo,
    broadcaster,
    logger: crmLogger,
  });
  app.use(
    createCrmWebhooksRouter({
      env,
      receiveOutboundMessage: receiveCrmOutboundMessage,
      receiveDomainEvent: receiveCrmDomainEvent,
      listConversations,
      listMessages,
      replyAsHuman,
      markAsRead,
      conversationRepo,
      messageRepo,
      caseRepo,
      whatsappSender,
      templateRepo: messageTemplateRepo,
      quickReplyRepo,
      mediaStorage,
      settingsService: systemSettingsService,
      broadcaster,
    }),
  );

  const effectiveFrontendUrl = (
    env.FRONTEND_URL ||
    (env.CORS_ALLOWED_ORIGINS ? env.CORS_ALLOWED_ORIGINS.split(",")[0]?.trim() || "" : "") ||
    "http://localhost:8080"
  ).replace(/\/$/, "");

  const telegramLogger = logger.child({ module: "telegram" });
  const telegramGateway = new TelegramGatewayHttp({
    logger: telegramLogger,
    defaultBotToken: env.TELEGRAM_BOT_TOKEN,
    defaultChatId: env.TELEGRAM_DEFAULT_CHAT_ID,
    getToken: async () => (await systemSettingsService.getTelegramSettings().catch(() => null))?.botToken,
  });
  const sendTelegramAlert = new SendTelegramAlertUseCase({
    gateway: telegramGateway,
    getSettings: () => systemSettingsService.getTelegramSettings(),
    logger: telegramLogger,
  });
  const alertCooldownCache = new AlertCooldownCacheService(30 * 60 * 1000, {
    tryAcquire: async (key, cooldownMs) => {
      const ok = await redisClient.set(
        `telegram:alert-cooldown:${key}`,
        "1",
        "PX",
        cooldownMs,
        "NX",
      );
      return ok === "OK";
    },
    release: async (key) => {
      await redisClient.del(`telegram:alert-cooldown:${key}`);
    },
  });
  const driveFileSyncStore = new SystemSettingsDriveFileSyncStore(systemSettingsRepo);
  const reportDriveFileSync = new ReportDriveFileSyncUseCase({
    driveFileSyncStore,
    sendTelegramAlert,
    getSettings: () => systemSettingsService.getTelegramSettings(),
    cooldownCache: alertCooldownCache,
    frontendUrl: effectiveFrontendUrl,
    logger: telegramLogger,
  });
  app.use(
    createDriveSyncIntegrationRouter({
      env,
      reportDriveFileSync,
      logger: telegramLogger,
    }),
  );

  // A partir de aqui toda request pasa por la sesion real (docs/spec/06_BACKEND_GAPS.md
  // §1.b) — health, metrics y el webhook de WhatsApp quedan afuera a proposito (no
  // tienen identidad de agente; usan su propia verificacion).
  app.use(
    createSessionMiddleware({
      sessionStore,
      agentRepo,
      sessionTtlSeconds: env.SESSION_TTL_SECONDS,
      sessionLifecycle,
    }),
  );
  app.use(
    createAuthRouter({
      login,
      logout,
      changePassword,
      updateAvailability,
      sessionTtlSeconds: env.SESSION_TTL_SECONDS,
      auditRepo,
      agentRepo,
      sessionStore,
      sessionLifecycle,
    }),
  );

  app.use(
    createConversationsRouter({
      listConversations,
      searchConversations,
      listMessages,
      markAsRead,
      replyAsHuman,
      takeControl,
      deriveConversation,
      caseRepo,
      conversationRepo,
      messageRepo,
      broadcaster,
      settingsService: systemSettingsService,
      whatsappSender,
      templateRepo: messageTemplateRepo,
      mediaStorage,
      auditRepo,
    }),
  );
  app.use(
    createZernioHistorySyncRouter({
      startSync: startZernioHistorySync,
      getStatus: getZernioHistorySyncStatus,
    }),
  );
  app.use(createDepartmentsRouter({ listDepartments, listAgents }));
  app.use(
    createAgentsAdminRouter({
      createAgent,
      updateAgent,
      deactivateAgent,
      resetAgentPassword,
    }),
  );
  app.use(
    createDepartmentsAdminRouter({
      createDepartment,
      updateDepartment,
      deactivateDepartment,
      addCase: addDepartmentCase,
      deleteCase: deleteDepartmentCase,
      listCases: listDepartmentCases,
    }),
  );
  const testTelegramConnection = new TestTelegramConnectionUseCase({
    gateway: telegramGateway,
    logger: telegramLogger,
  });
  const checkSystemAlerts = new CheckSystemAlertsUseCase({
    caseRepo,
    escalationRepo,
    analyticsRepo,
    sendTelegramAlert,
    getSettings: () => systemSettingsService.getTelegramSettings(),
    cooldownCache: alertCooldownCache,
    appPublicUrl: env.APP_PUBLIC_URL,
    frontendUrl: effectiveFrontendUrl,
    logger: telegramLogger,
    broadcaster,
    driveFileSyncStore,
  });
  const telegramAlertWatcher = new TelegramAlertWatcherService({
    checkAlertsUseCase: checkSystemAlerts,
    logger: telegramLogger,
  });
  telegramAlertWatcher.start();

  const sendTelegramDigest = new SendTelegramDigestUseCase({
    analyticsRepo,
    caseRepo,
    agentRepo,
    sendTelegramAlert,
    getSettings: () => systemSettingsService.getTelegramSettings(),
    appPublicUrl: env.APP_PUBLIC_URL,
    logger: telegramLogger,
    driveFileSyncStore,
  });
  const telegramDigestScheduler = new TelegramDigestSchedulerService({
    sendDigestUseCase: sendTelegramDigest,
    getSettings: () => systemSettingsService.getTelegramSettings(),
    logger: telegramLogger,
    acquireSlotLock: async (slotKey, ttlSeconds) => {
      const ok = await redisClient.set(`telegram:digest-slot:${slotKey}`, "1", "EX", ttlSeconds, "NX");
      return ok === "OK";
    },
    releaseSlotLock: async (slotKey) => {
      await redisClient.del(`telegram:digest-slot:${slotKey}`);
    },
  });
  telegramDigestScheduler.start();

  const telegramAiCopilotAdapter = new TelegramAiCopilotAdapter({
    settingsService: systemSettingsService,
    logger: telegramLogger,
  });
  const answerTelegramCopilotQuestion = new AnswerTelegramCopilotQuestionUseCase({
    copilotPort: telegramAiCopilotAdapter,
    gateway: telegramGateway,
    caseRepo,
    agentRepo,
    analyticsRepo,
    getSettings: () => systemSettingsService.getTelegramSettings(),
    appPublicUrl: env.APP_PUBLIC_URL,
    frontendUrl: effectiveFrontendUrl,
    logger: telegramLogger,
  });

  const handleTelegramWebhook = new HandleTelegramWebhookUseCase({
    gateway: telegramGateway,
    getSettings: () => systemSettingsService.getTelegramSettings(),
    caseRepo,
    agentRepo,
    analyticsRepo,
    sendTelegramDigest,
    answerCopilotQuestion: answerTelegramCopilotQuestion,
    appPublicUrl: env.APP_PUBLIC_URL,
    frontendUrl: effectiveFrontendUrl,
    logger: telegramLogger,
  });
  app.use(createTelegramRouter({ handleWebhookUseCase: handleTelegramWebhook, logger: telegramLogger }));
  app.use(
    createTelegramSnapshotRouter({
      analyticsRepo,
      caseRepo,
      agentRepo,
      settingsService: systemSettingsService,
      logger: telegramLogger,
      appPublicUrl: env.APP_PUBLIC_URL,
      frontendUrl: effectiveFrontendUrl,
    }),
  );

  // Redirecciones amigables para enlaces emitidos previamente al backend
  app.get(["/cases/:caseId", "/case/:caseId"], async (req, res) => {
    const rawCaseId = req.params.caseId;
    const caseId = (Array.isArray(rawCaseId) ? rawCaseId[0] : rawCaseId) || "";
    const settings = await systemSettingsService.getTelegramSettings().catch(() => null);
    const frontendBase = (
      (settings?.frontendUrl && settings.frontendUrl.trim() !== "")
        ? settings.frontendUrl.trim()
        : effectiveFrontendUrl
    ).replace(/\/$/, "");

    try {
      const c = await caseRepo.findById(caseId);
      if (c?.case?.conversationId) {
        return res.redirect(302, `${frontendBase}/bandeja?conversationId=${c.case.conversationId}`);
      }
    } catch {
      // ignorar y redirigir a bandeja
    }
    return res.redirect(302, `${frontendBase}/bandeja`);
  });

  app.get(["/casos", "/bandeja"], async (_req, res) => {
    const settings = await systemSettingsService.getTelegramSettings().catch(() => null);
    const frontendBase = (
      (settings?.frontendUrl && settings.frontendUrl.trim() !== "")
        ? settings.frontendUrl.trim()
        : effectiveFrontendUrl
    ).replace(/\/$/, "");
    return res.redirect(302, `${frontendBase}/bandeja`);
  });

  app.get(["/settings", "/configuracion"], async (_req, res) => {
    const settings = await systemSettingsService.getTelegramSettings().catch(() => null);
    const frontendBase = (
      (settings?.frontendUrl && settings.frontendUrl.trim() !== "")
        ? settings.frontendUrl.trim()
        : effectiveFrontendUrl
    ).replace(/\/$/, "");
    return res.redirect(302, `${frontendBase}/configuracion`);
  });

  app.use(createAuditRouter({ listAuditEvents, getAuditStats, listAgentSessions }));
  app.use(
    createSettingsRouter({
      settingsService: systemSettingsService,
      logger: logger.child({ module: "settings" }),
      departmentRepo,
      agentRepo,
      testTelegramConnection,
      checkSystemAlerts,
      sendTelegramDigest,
      sendTelegramAlert,
      telegramGateway,
      driveFileSyncStore,
      auditRepo,
      appPublicUrl: env.APP_PUBLIC_URL,
    }),
  );
  app.use(createRagRouter({ ragService, logger: aiLogger }));
  app.use(
    "/api/prompts",
    createPromptsRouter({
      listPrompts,
      getPrompt,
      saveVersion: savePromptVersion,
      publishVersion: publishPromptVersion,
      rollbackVersion: rollbackPromptVersion,
      simulatePrompt,
    }),
  );
  app.use(
    createN8nWorkflowsRouter({
      listN8nWorkflows,
      upsertN8nWorkflow,
      deactivateN8nWorkflow,
    }),
  );
  app.use(
    createCasesRouter({
      caseRepo,
      workflowExecutionRepo,
      claimCase,
      assignCase,
      disableAutomation,
      reactivateAutomation,
      getCaseSummary,
      completeCase,
      cancelCase,
      transferCase,
      scheduleCase,
      syncCaseBalance,
      syncCaseData,
      triggerCaseDiagnostic,
      getDashboard,
      broadcaster,
    }),
  );
  app.use(
    createEscalationsRouter({
      listEscalations,
      drainQueue: drainDepartmentQueue,
      departmentRepo,
    }),
  );
  app.use(
    createRealtimeRouter({
      broadcaster,
      drainQueue: drainDepartmentQueue,
      sessionLifecycle,
      agentRepo,
    }),
  );
  const qualityCopilotRepo = new QualityCopilotRepositoryPg(pgPool);
  const queryQualityCopilot = new QueryQualityCopilotUseCase(
    qualityCopilotRepo,
    ollamaProvider,
    systemSettingsService,
    {
      batchEnqueue: batchEnqueueQualityReviews,
      agentRepo,
    },
  );

  app.use(
    createQualityRouter({
      listReviews: listQualityReviews,
      getReview: getQualityReview,
      getAgentStats: getAgentQualityStats,
      getScoreEvolution: getQualityScoreEvolution,
      requestOnDemand: requestOnDemandReview,
      addCoachingNote,
      markReviewed: markReviewReviewed,
      batchEnqueue: batchEnqueueQualityReviews,
      copilotRepo: qualityCopilotRepo,
      queryCopilot: queryQualityCopilot,
      getPendingCount: async ({ actor, agentId, departmentId }) => {
        const departmentIds = await resolveQualityDepartmentScope(
          actor,
          agentRepo,
          departmentId,
        );
        return qualityRepo.countByStatus("pending", { agentId, departmentIds });
      },
    }),
  );
  app.use(
    createMessageTemplatesRouter({
      createTemplate: createMessageTemplate,
      listTemplates: listMessageTemplates,
      deleteTemplate: deleteMessageTemplate,
      syncTemplateStatus,
      syncRemoteTemplates,
      templateRepo: messageTemplateRepo,
    }),
  );
  app.use(
    createInternalChatRouter({
      getOrCreateDirectThread,
      listThreads: listInternalThreads,
      listMessages: listInternalMessages,
      sendInternalMessage,
      markThreadAsRead: markInternalThreadAsRead,
    }),
  );
  app.use(
    createCampaignsRouter({
      createCampaign,
      importRecipients: importCampaignRecipients,
      startCampaign,
      suspendCampaign,
      resumeCampaign,
      listCampaigns,
      getCampaign,
      deleteCampaign,
    }),
  );
  app.use(
    createQuickRepliesRouter({
      createQuickReply,
      updateQuickReply,
      deleteQuickReply,
      listQuickReplies,
      resolveQuickReply,
      refineTone: refineQuickReplyTone,
    }),
  );
  app.use(
    createAnalyticsRouter({
      getOverview: getAnalyticsOverview,
      getCasesDistribution,
      getAIEfficiency,
      getAgentsPerformance,
      getInfrastructureAlerts,
      getDepartmentsSummary,
      listCases: listAnalyticsCases,
      listCustomers: listAnalyticsCustomers,
      getExportEstimate: getAnalyticsExportEstimate,
      exportExcel: exportAnalyticsExcel,
      getAgentSessions,
    }),
  );
  app.use(createTagsRouter({ listTags, createTag, updateTag, deleteTag }));
  app.use(
    createCustomersRouter({
      listCustomers,
      getCustomer,
      createCustomer,
      updateCustomer,
      deleteCustomer,
      syncCustomerIsp,
      openOrCreateConversation: openOrCreateCustomerConversation,
    }),
  );
  app.use(createCoverageRouter({ coverageService }));

  app.use(createErrorHandler(logger));

  void enqueueQualityReview.reclaimPending().catch((err) => {
    qualityLogger.warn({ err }, "reclaimPending de quality fallo al arrancar");
  });

  const shutdown = async (): Promise<void> => {
    scheduledReminderNotifier.stop();
    aiWaitingRescue.stop();
    sessionLifecycle.stop();
    telegramAlertWatcher.stop();
    telegramDigestScheduler.stop();
    campaignWorker.stopWorker();
    zernioHistorySyncWorker.stopWorker();
    enqueueQualityReview.stop();
    inboundBuffer.clearAllTimers();
    await Promise.all([pgPool.end(), redisClient.quit().catch(() => undefined)]);
  };

  return {
    env,
    app,
    pgPool,
    redisClient,
    logger,
    inboundBuffer,
    cancelCase,
    expirationService,
    quickReplyCatalogService,
    systemSettingsService,
    coverageService,
    telegramGateway,
    testTelegramConnection,
    sendTelegramAlert,
    checkSystemAlerts,
    telegramAlertWatcher,
    sendTelegramDigest,
    telegramDigestScheduler,
    handleTelegramWebhook,
    answerTelegramCopilotQuestion,
    shutdown,
  };
}
