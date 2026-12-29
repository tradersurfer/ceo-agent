const SalesIntakeBridge = require('../departments-subagents/marketing/sales-intake/src/SalesIntakeBridge');
const OnboardingCommsBridge = require('../departments-subagents/marketing/onboarding-comms/src/OnboardingCommsBridge');
const DisputeAgentBridge = require('../examples/dispute-agent/src/DisputeAgentBridge');
const HermesBridge = require('../departments-subagents/operations/hermes/src/HermesBridge');

/**
 * Registers workflow-step executors backed by the default Sales Intake and
 * Onboarding Comms bridges, Hermes (COO), and the optional Dispute Agent
 * example onto a WorkflowRuntime instance. One executor is registered per
 * allowed task type on each bridge, so a workflow step with type: 'create_lead'
 * will actually call SalesIntakeBridge.trigger() when the workflow runs.
 *
 * Hermes exposes runTask() rather than trigger(); the executor calls whichever
 * the bridge implements. Hermes now returns 'triggered' when a real gateway
 * is configured and the POST /v1/runs submission succeeds (issue #36,
 * ADR-001b/ADR-009); it returns 'blocked' on validation or off_limits
 * rejection, 'queued' only when no gateway is configured, and 'failed' on a
 * real network/auth/429 error — so a Hermes workflow step now honestly
 * completes when a gateway is actually connected, instead of always failing.
 *
 * Bridge trigger() results are translated into WorkflowRuntime's pass/fail
 * contract. Only a bridge status of 'triggered' counts as workflow success.
 * 'blocked' (validation failed), 'failed' (runtime error), and 'queued'
 * (validated but this install hasn't configured the bridge's runtime URL)
 * all count as WORKFLOW FAILURE — a step that only got queued did not
 * actually do anything, and marking it "completed" would be dishonest
 * bookkeeping. An unconfigured runtime surfaces as a clear, retryable
 * failure instead of a fake success.
 *
 * NOTE: bridges read their allowlists (CEO_AGENT_PROJECTS, CEO_AGENT_APPROVERS)
 * from environment variables at module-load time. By default these are
 * empty/locked-down — see sdk/Permissions.js — so a workflow step will be
 * blocked at validation until the install explicitly sets CEO_AGENT_PROJECTS
 * to include whatever project id the workflow uses.
 *
 * @param {import('./WorkflowRuntime').WorkflowRuntime} workflowRuntime Runtime to register onto.
 * @param {object} [options] Registration options.
 * @param {string} [options.project] Default project id used when a workflow
 *   step doesn't specify one on its own input/context.
 * @param {string} [options.approvedBy] Default approver id. Defaults to 'ceo_agent'.
 * @returns {{sales_intake_agent: object, onboarding_comms_agent: object, dispute_agent: object, hermes: object}} The instantiated bridges.
 */
function registerBridgeExecutors(workflowRuntime, options = {}) {
  const defaultProject = options.project || process.env.CEO_AGENT_DEFAULT_PROJECT || null;
  const defaultApprovedBy = options.approvedBy || 'ceo_agent';

  const bridges = {
    sales_intake_agent: new SalesIntakeBridge(),
    onboarding_comms_agent: new OnboardingCommsBridge(),
    dispute_agent: new DisputeAgentBridge(),
    hermes: new HermesBridge(),
  };

  for (const bridge of Object.values(bridges)) {
    // Hermes keeps executors registered for its full catalog so workflow
    // registry drift stays honest; HermesBridge still rejects types that
    // are not on the runtime allowlist.
    const taskTypes = bridge.agentId === 'hermes' && Array.isArray(HermesBridge.ALL_TASK_TYPES)
      ? HermesBridge.ALL_TASK_TYPES
      : bridge.allowedTaskTypes;
    for (const taskType of taskTypes) {
      workflowRuntime.registerExecutor(taskType, buildExecutor(bridge, taskType, defaultProject, defaultApprovedBy));
    }
  }

  return bridges;
}

/**
 * Builds one WorkflowRuntime executor function for a given bridge + task type.
 * @param {import('../sdk/BaseBridge')} bridge Bridge instance.
 * @param {string} taskType Task type this executor handles.
 * @param {string|null} defaultProject Default project id.
 * @param {string} defaultApprovedBy Default approver id.
 * @returns {Function} Executor compatible with WorkflowRuntime.registerExecutor().
 */
function buildExecutor(bridge, taskType, defaultProject, defaultApprovedBy) {
  return async ({ step, input, context }) => {
    const merged = { ...input, ...context, ...(step.params || {}) };
    const project = merged.project || defaultProject;

    const task = {
      agent: bridge.agentId,
      type: taskType,
      project,
      goal: merged.goal || `Execute ${taskType} for project ${project}`,
      task: merged.task || `${taskType} triggered by workflow step ${step.id}`,
      // Approver is the workflow runtime's configured identity, never a
      // caller-supplied field on input/context/step.params (#130).
      approved_by: defaultApprovedBy,
      approval_token: merged.approval_token || null,
      payload: merged.payload || merged,
    };

    // Most bridges expose trigger(); Hermes exposes runTask(). Call whichever
    // the bridge actually implements so a single executor path covers all four.
    const invoke = typeof bridge.trigger === 'function'
      ? bridge.trigger.bind(bridge)
      : bridge.runTask.bind(bridge);
    const result = await invoke(task);

    if (result.status === 'triggered') {
      // ADR-009 §3 / issue #95: a 'triggered' submission is only a real
      // workflow success once the run actually resolves. Bridges that
      // expose awaitRun() (currently only Hermes -- submit-now/resolve-
      // later is not a shape SalesIntakeBridge/OnboardingCommsBridge/
      // DisputeAgentBridge have) are followed to their real terminal
      // outcome here; other bridges' synchronous 'triggered' is unchanged.
      if (typeof bridge.awaitRun === 'function' && result.run_id) {
        const resolution = await bridge.awaitRun(result.run_id);
        if (resolution.status === 'completed') {
          return { status: 'ok', bridgeResult: { ...result, resolution } };
        }
        return {
          status: 'failed',
          error: resolution.reason || `Hermes run ${result.run_id} did not complete (status: ${resolution.status}).`,
          bridgeResult: { ...result, resolution },
        };
      }
      return { status: 'ok', bridgeResult: result };
    }

    // Only a configured Hermes with a real gateway hand-off returns
    // 'triggered' (issue #36); 'blocked'/'queued'/'failed' all fall through
    // to workflow failure below, honestly. blocked uses errors on
    // trigger()-style bridges and blockers on Hermes runTask().
    const reason = result.status === 'blocked'
      ? (result.errors || result.blockers || []).join('; ')
      : result.summary || result.error || `Bridge returned status: ${result.status}`;

    return { status: 'failed', error: reason, bridgeResult: result };
  };
}

module.exports = { registerBridgeExecutors };
