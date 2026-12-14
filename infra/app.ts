import { OperationsStack } from './operations';
import { App, Aspects, CliCredentialsStackSynthesizer, Tags } from 'aws-cdk-lib';
import { CfnBucket } from 'aws-cdk-lib/aws-s3';
import { IdentityStack, WebStack } from './stacks';

export function createApp(): App {
  // Use the selected AWS session to deploy the CDK stacks.
  const app = new App({ defaultStackSynthesizer: new CliCredentialsStackSynthesizer() });
  Tags.of(app).add('owner', 'customer-orders');
  Tags.of(app).add('username', 'customer-orders');
  Tags.of(app).add('project', 'openai-agents-api-plugin-auth-demo');

  // Enforce Block Public Access even for buckets created by higher-level constructs.
  Aspects.of(app).add({
    visit(node) {
      if (node instanceof CfnBucket) {
        node.publicAccessBlockConfiguration = {
          blockPublicAcls: true,
          blockPublicPolicy: true,
          ignorePublicAcls: true,
          restrictPublicBuckets: true,
        };
      }
    },
  });

  const env = { region: 'us-east-1' };
  const identity = new IdentityStack(app, 'PluginAuthIdentity', { env, stackName: 'openai-agents-api-plugin-auth-demo-identity' });
  const web = new WebStack(app, 'PluginAuthWeb', { env });
  new OperationsStack(app, 'PluginAuthOperations', {
    env, identity, web, stackName: 'openai-agents-api-plugin-auth-demo-operations',
  });
  return app;
}

if (require.main === module) {
  createApp().synth();
}
