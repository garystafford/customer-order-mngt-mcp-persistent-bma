import { FetchHttpHandler } from '@smithy/fetch-http-handler';
import {
  AdminAddUserToGroupCommand, AdminCreateUserCommand, AdminGetUserCommand,
  AdminListGroupsForUserCommand, AdminSetUserPasswordCommand, CognitoIdentityProviderClient,
  DescribeUserPoolCommand, UserNotFoundException,
} from '@aws-sdk/client-cognito-identity-provider';
import { config, credentials, identities, region } from './identity';

async function main() {
  const api = new CognitoIdentityProviderClient({ region, requestHandler: new FetchHttpHandler({requestTimeout:35000}) });
  const UserPoolId = config.UserPoolId;
  const { UserPool } = await api.send(new DescribeUserPoolCommand({ UserPoolId }));
  const tags = UserPool?.UserPoolTags;
  if (tags?.project !== 'openai-agents-api-plugin-auth-demo' || tags.owner !== 'customer-orders' || tags.username !== 'customer-orders') {
    throw new Error('Unexpected pool tags');
  }
  console.log('Verified deployed pool tags and target region.');
  const values = credentials(true);
  for (const { email, group, key } of identities) {
    const user = { UserPoolId, Username: email };
    const existing = await api.send(new AdminGetUserCommand(user)).catch(error => {
      if (!(error instanceof UserNotFoundException)) throw error;
    });
    if (!existing) {
      await api.send(new AdminCreateUserCommand({
        ...user, MessageAction: 'SUPPRESS',
        UserAttributes: [{ Name: 'email', Value: email }, { Name: 'email_verified', Value: 'true' }],
      }));
    }
    if (!existing || existing.UserStatus === 'FORCE_CHANGE_PASSWORD') {
      await api.send(new AdminSetUserPasswordCommand({ ...user, Password: values[key], Permanent: true }));
    }
    const memberships = async () => (await api.send(new AdminListGroupsForUserCommand(user))).Groups ?? [];
    const groups = await memberships();
    if (!groups.length) await api.send(new AdminAddUserToGroupCommand({ ...user, GroupName: group }));
    const assigned = await memberships();
    const result = await api.send(new AdminGetUserCommand(user));
    if (assigned.length !== 1 || assigned[0].GroupName !== group || result.UserStatus !== 'CONFIRMED' || !result.Enabled) {
      throw new Error('Unexpected user state or group for ' + email);
    }
    console.log(email, 'confirmed, enabled and assigned to', group);
  }
}
main().catch(error => {
  console.error(error.name, error.name === 'Error' ? error.message : error.$metadata?.httpStatusCode);
  process.exitCode = 1;
});
