// Read-only comparison against the deployed stack, independent of cached outputs.
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { savedAgentDefinition } from '../infra/agent-definition';
import { request, agentId } from '../services/saved-agent';

async function verify() {
  const stack='openai-agents-api-plugin-auth-demo-operations';
  const outputs=JSON.parse(execFileSync('aws',['cloudformation','describe-stacks','--region','us-east-1',
    '--stack-name',stack,'--query','Stacks[0].Outputs','--output','json','--no-cli-pager'],{encoding:'utf8'}));
  const deployed=Object.fromEntries(outputs.map((o:{OutputKey:string;OutputValue:string})=>[o.OutputKey,o.OutputValue]));
  const id=agentId(deployed.BedrockAgentId);
  const agent=await request('GET',id);
  const expected=savedAgentDefinition();
  if (agent.id!==id || agent.name!==deployed.BedrockAgentName || agent.model!==deployed.BedrockModelId ||
      agent.role_arn!==deployed.BedrockSessionRoleArn) throw Error('Saved agent identity, model or role differs from stack outputs');
  if (agent.instructions!==expected.instructions) throw Error('Saved instructions differ from the local agent definition');
  const text=agent.text as {format?:{type?:string;schema?:unknown}}|undefined;
  if(text?.format?.type!=='json_schema'||!isDeepStrictEqual(text.format.schema,expected.text.format.schema))
    throw Error('Saved response schema differs from the worker contract');
  if(!agent.metadata?.deployment || agent.metadata.project!=='openai-agents-api-plugin-auth-demo' ||
      agent.metadata.owner!=='customer-orders' || agent.metadata.username!=='customer-orders') throw Error('Missing agent ownership metadata');
  console.log('Verified saved agent',agent.name,id,agent.model,'including role, skill instructions, response schema and ownership.');
}
verify().catch(err=>{ console.error(err.message); process.exitCode=1; });
