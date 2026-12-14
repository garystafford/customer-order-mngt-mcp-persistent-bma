import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';

const store = new S3Client({});
const types = new Map([
  ['favicon.svg','image/svg+xml'],
  ['index.html','text/html'], ['styles.css','text/css'],
  ['app.js','text/javascript'], ['assistant.js','text/javascript'],
]);

// Called only after a session check. No generic S3 key or prefix access.
export async function asset(path:string): Promise<APIGatewayProxyStructuredResultV2> {
  const Key = path === '/' ? 'index.html' : path.slice(1);
  const type = types.get(Key);
  if (!type) return {statusCode:404,body:''};
  const data = await store.send(new GetObjectCommand({Bucket:process.env.ASSETS_BUCKET, Key}));
  return {
    statusCode:200, body:await data.Body!.transformToString(),
    headers:{
      'content-type':type+'; charset=utf-8','cache-control':'private, no-store',
      'content-security-policy':"default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'x-content-type-options':'nosniff','referrer-policy':'no-referrer',
    },
  };
}
