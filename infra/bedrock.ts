import { savedAgentDefinition } from './agent-definition';
import { join } from 'node:path';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { Runtime } from 'aws-cdk-lib/aws-lambda';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { CfnOutput, CustomResource, Duration, Stack, Tags } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Queue, QueueEncryption } from 'aws-cdk-lib/aws-sqs';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import type { Function as Lambda } from 'aws-cdk-lib/aws-lambda';

export function bindManagedAgent(stack:Stack, worker:Lambda, tableArn:string) {
  // A delayed message retires a conversation even if the user closes the tab.
  // The queue contains only random cleanup IDs, never credentials or transcripts.
  const expiry=new Queue(stack,'ConversationExpiry',{
    encryption:QueueEncryption.SQS_MANAGED, enforceSSL:true,
    visibilityTimeout:Duration.minutes(20), retentionPeriod:Duration.days(4),
  });
  expiry.grantSendMessages(worker);
  worker.addEventSource(new SqsEventSource(expiry,{batchSize:1}));
  worker.addEnvironment('CHAT_EXPIRY_QUEUE',expiry.queueUrl);
  worker.addToRolePolicy(new iam.PolicyStatement({
    actions:['dynamodb:GetItem','dynamodb:PutItem','dynamodb:DeleteItem'],resources:[tableArn],
    conditions:{'ForAllValues:StringLike':{'dynamodb:LeadingKeys':['cleanup#*']}},
  }));

  // CDK loads context from cdk.json. Tests also synthesize stacks without a CLI context.
  const model: unknown = stack.node.tryGetContext('bedrockModelId') ?? 'us.openai.example';
  if (typeof model !== 'string' || !/^us\.openai\.[a-z0-9][a-z0-9.-]*$/.test(model)) {
    throw new Error('Set context.bedrockModelId to a US OpenAI inference profile ID in cdk.json.');
  }
  const base = 'arn:'+stack.partition+':bedrock:';
  const project = base+stack.region+':'+stack.account+':project/default';
  const profile = base+stack.region+':'+stack.account+':inference-profile/'+model;
  const sessions = project+'/openai-session/*';
  const role = new iam.Role(stack, 'BedrockSessionRole', {
    assumedBy: new iam.ServicePrincipal('bedrock.amazonaws.com').withConditions({
      StringEquals:{'aws:SourceAccount':stack.account}, ArnLike:{'aws:SourceArn':sessions},
    }),
    inlinePolicies:{Inference:new iam.PolicyDocument({statements:[new iam.PolicyStatement({
      actions:['bedrock:InvokeModel','bedrock:InvokeModelWithResponseStream'],
      resources:[project,profile,
        ...['us-east-1','us-east-2','us-west-2'].map(region=>base+region+'::foundation-model/'+model.slice(3))],
    })]})},
  });
  Tags.of(role).add('ManagedAgentsExecutionRole','enabled');
  // The deployment role provisions the definition. The worker can only
  // create sessions from this stack's saved agent with overrides disabled.
  const agentName='customer-order-management';
  const agentPrefix=project+'/openai-agent/';
  const logs=new LogGroup(stack,'SavedAgentManagerLogs',{retention:RetentionDays.ONE_WEEK});
  const provisioner=new iam.Role(stack,'SavedAgentManagerRole',{assumedBy:new iam.ServicePrincipal('lambda.amazonaws.com')});
  logs.grantWrite(provisioner);
  const manager=new NodejsFunction(stack,'SavedAgentManager',{
    role:provisioner,logGroup:logs,entry:join(__dirname,'../services/saved-agent.ts'),handler:'handler',
    runtime:Runtime.NODEJS_24_X,timeout:Duration.seconds(160),memorySize:256,
    environment:{BMA_STACK_ID:stack.stackId},
    bundling:{target:'node24',bundleAwsSDK:true,minify:true,sourceMap:false},
  });
  manager.addToRolePolicy(new iam.PolicyStatement({
    actions:['bedrock:ListOpenAIAgents'],resources:[project],
  }));
  manager.addToRolePolicy(new iam.PolicyStatement({
    actions:['bedrock:GetOpenAIAgent','bedrock:DeleteOpenAIAgent'],resources:[agentPrefix+'*'],
  }));
  manager.addToRolePolicy(new iam.PolicyStatement({
    actions:['bedrock:CreateOpenAIAgent','bedrock:UpdateOpenAIAgent'],resources:[agentPrefix+'*',profile],
  }));
  manager.addToRolePolicy(new iam.PolicyStatement({
    actions:['iam:PassRole'],resources:[role.roleArn],
    conditions:{StringEquals:{'iam:PassedToService':'bedrock.amazonaws.com'},ArnLike:{'iam:AssociatedResourceArn':agentPrefix+'*'}},
  }));
  const agent=new CustomResource(stack,'SavedBedrockAgent',{
    serviceToken:manager.functionArn,resourceType:'Custom::OpenAIAgent',serviceTimeout:Duration.minutes(4),
    // A static snapshot in the template lets CloudFormation restore the old
    // instructions and schema on rollback. Never include user data here.
    properties:{Name:agentName,Model:model,RoleArn:role.roleArn,Definition:JSON.stringify(savedAgentDefinition()),
      Owner:'customer-orders',Username:'customer-orders',Project:'openai-agents-api-plugin-auth-demo'},
  });
  worker.addToRolePolicy(new iam.PolicyStatement({
    actions:['bedrock:CreateOpenAISession'],resources:[sessions],
  }));
  worker.addToRolePolicy(new iam.PolicyStatement({
    actions:['bedrock:CreateOpenAISession'],resources:[agentPrefix+agent.ref],
    conditions:{Bool:{
      'bedrock:OpenAIAgentsOverrideModel':'false','bedrock:OpenAIAgentsOverrideInstructions':'false',
      'bedrock:OpenAIAgentsOverrideTools':'false','bedrock:OpenAIAgentsOverrideMultiAgent':'false',
    }},
  }));
  worker.addToRolePolicy(new iam.PolicyStatement({
    actions:['bedrock:GetOpenAISession','bedrock:SendOpenAISessionEvents',
      'bedrock:GetOpenAISessionItems','bedrock:DeleteOpenAISession'],
    resources:[sessions],
  }));
  const display={BMA_AGENT_ID:agent.ref,BMA_AGENT_NAME:agentName,BMA_MODEL_ID:model};
  for(const [key,value] of Object.entries(display)) worker.addEnvironment(key,value);
  new CfnOutput(stack,'BedrockAgentId',{value:agent.ref});
  new CfnOutput(stack,'BedrockAgentName',{value:agentName});
  new CfnOutput(stack,'BedrockSessionRoleArn',{value:role.roleArn});
  new CfnOutput(stack,'BedrockModelId',{value:model});
  return display;
}
