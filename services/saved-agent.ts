// CloudFormation owns the saved definition. The web worker never receives
// permissions to provision agents or pass a role to Bedrock.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { Sha256 } from '@aws-crypto/sha256-js';
import { HttpRequest } from '@smithy/protocol-http';
import { SignatureV4 } from '@smithy/signature-v4';
import type { CloudFormationCustomResourceEvent as Event } from 'aws-lambda';

const host='bedrock.us-east-1.amazonaws.com';
const root='/openai/v1/agents';
const signer=new SignatureV4({region:'us-east-1', service:'bedrock',sha256:Sha256,credentials:defaultProvider()});
export class ApiError extends Error {
  constructor(readonly status:number,code:string) {
    super('Bedrock saved agent HTTP '+status+' '+(/^[A-Za-z0-9_.-]{1,80}$/.test(code)?code:''));
  }
}

export function agentId(value:unknown):string {
  if (typeof value!=='string'||!/^[-_a-zA-Z0-9]{1,256}$/.test(value)||value==='sessions') throw Error('Invalid saved agent ID');
  return value;
}
type Agent = {id:string;name:string;model:string;role_arn:string;metadata?:Record<string,string>;instructions:string;text:unknown};
type Result=Agent & {data?:Agent[];has_more?:boolean;last_id?:string};
export type Request=(method:'GET'|'POST'|'DELETE',id?:string,body?:object,after?:string)=>Promise<Result>;
export const request:Request=async(method,id,body,after)=>{
  const path=root+(id?'/'+agentId(id):'');
  const query:Record<string,string>=after?{after:agentId(after)}:{};
  const payload=body?JSON.stringify(body):undefined;
  const req=await signer.sign(new HttpRequest({
    protocol:'https:',hostname:host,method,path,query,body:payload,
    headers:{host,'content-type':'application/json',accept:'application/json'},
  }));
  const resp=await fetch('https://'+host+path+(after?'?after='+after:''),{
    headers:req.headers,method,body:payload,redirect:'error',signal:AbortSignal.timeout(12000),
  });
  const json:any=await resp.json().catch(()=>({}));
  if (!resp.ok) throw new ApiError(resp.status,String(json?.error?.code??json?.__type??''));
  return json;
};

// Match the CloudFormation resource, never just a display name. This also
// recovers a Create that succeeded but whose response didn't reach the stack.
export async function reconcile(e:Event,call:Request=request) {
  if (e.StackId!==process.env.BMA_STACK_ID || e.ResourceType!=='Custom::OpenAIAgent') throw Error('Wrong agent stack');
  const key=createHash('sha256').update(e.StackId+'/'+e.LogicalResourceId).digest('hex');
  const props=e.ResourceProperties;
  const owned=(a:Agent)=>a.metadata?.deployment===key;
  if(e.RequestType==='Delete' && e.PhysicalResourceId==='unprovisioned') return 'unprovisioned';
  let id:string|undefined;
  if(e.RequestType==='Create'){
    let after:string|undefined;
    do {
      const page=await call('GET',undefined,undefined,after);
      if(!Array.isArray(page.data)) throw Error('Bad saved agent list');
      const existing=page.data.find(owned);
      if(existing) return agentId(existing.id);
      after=page.has_more?agentId(page.last_id??page.data.at(-1)?.id):undefined;
    } while(after);
  } else {
    id=agentId(e.PhysicalResourceId);
    try {
      const existing=await call('GET',id);
      if(existing.id!==id || !owned(existing)) throw Error('Saved agent ownership mismatch');
      if(e.RequestType==='Delete') { await call('DELETE',id); return id; }
    } catch(err) {
      if(e.RequestType==='Delete' && err instanceof ApiError && err.status===404) return id;
      throw err;
    }
  }
  const {instructions,text}=JSON.parse(props.Definition);
  const saved=await call('POST',id,{
    name:props.Name,model:props.Model,role_arn:props.RoleArn,instructions,text,
    metadata:{deployment:key,owner:props.Owner,username:props.Username,project:props.Project},
  });
  if(id && saved.id!==id) throw Error('Unexpected saved agent update ID');
  return agentId(saved.id);
}

export async function handler(e:Event) {
  let physical=e.RequestType==='Create'?'unprovisioned':e.PhysicalResourceId;
  let status='FAILED',reason='Saved agent provisioning failed. Check the manager log.';
  for(let i=0;i<3;i++) {
    try {
      physical=await reconcile(e);
      status='SUCCESS'; reason='Saved agent synchronized'; break;
    } catch(err) {
      // Never log the request, response URL, instructions or full AWS errors.
      if(err instanceof ApiError) reason=err.message;
      console.error('Saved agent',e.RequestType,reason);
      if(i===2 || (err instanceof ApiError && ![403,429,500,502,503,504].includes(err.status))) break;
      await sleep(2000*(i+1));
    }
  }
  const body=JSON.stringify({Status:status,Reason:reason,PhysicalResourceId:physical,
    StackId:e.StackId,RequestId:e.RequestId,LogicalResourceId:e.LogicalResourceId});
  for(let i=0;i<3;i++){
    try {
      const response=await fetch(e.ResponseURL,{method:'PUT',headers:{'content-type':''},body,redirect:'error',signal:AbortSignal.timeout(6000)});
      if(response.ok) return;
    } catch { /* Don't expose a presigned URL. */ }
    await sleep(1000);
  }
  throw Error('Failed to acknowledge CloudFormation');
}
