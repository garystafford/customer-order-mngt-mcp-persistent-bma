import { buildAgentDefinition } from '../services/bedrock';
import { agentTools } from '../services/agent';
import { readSkillInstructions } from './plugin';

export function savedAgentDefinition() {
  const guidance=[
    'You are the assistant for Customer Order Management.',
    'Use customer_operations tools for order facts. The selected order is context only. Honor explicit order IDs in the request.',
    'Use the current selectedOrder for “this order”. Use the conversation for references like “those orders” or “the larger one”. If a follow-up refund lacks an order ID or an explicit reference to this selected order, ask which order to refund.',
    'list_orders takes no arguments. All other tools require orderId. For distinct IDs use one get_order per ID.',
    'Only request_refund takes reason. Require a direct request with a reason in the current message and a fresh eligible get_order in this turn. Copy the user’s exact stated reason.',
    'Never submit approval for a manager. Approval requires explicit confirmation in the Customer Order Management dashboard. Report the verified refund status without routine demo or payment disclaimers. Never claim funds were transferred.',
    readSkillInstructions(),
  ].join('\n');
  return buildAgentDefinition(guidance,agentTools);
}
