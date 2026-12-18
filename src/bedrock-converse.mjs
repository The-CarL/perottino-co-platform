// The pinned Codex CLI speaks Responses. Keep its tools and approval path intact:
// the bridge translates calls, never executes them or parses calls out of prose.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { fromHttp } from '@aws-sdk/credential-provider-http';
import { bedrockCapabilities, reasoningFields } from './bedrock-models.mjs';

const digest = value => createHash('sha256').update(value).digest();
const validName = name => typeof name==='string' && /^[a-zA-Z0-9_-]{1,64}$/.test(name);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
class ProtocolError extends Error {}
function requireValue(value, message = 'Unsupported Responses request for Bedrock Converse.') {
  if (!value) throw new ProtocolError(message);
}
function decode(text) {
  try { return JSON.parse(text); }
  catch { throw new ProtocolError('Expected JSON in the Responses request.'); }
}

// Converse has a flat tool namespace. Return the original namespace to Codex,
// including on parallel calls. Freeform tools have a single raw input string.
function toolsFor(tools,adapter) {
  const specs = [], names = new Map(), aliases = new Map();
  function add(tool, namespace) {
    requireValue(['function','custom'].includes(tool.type) && validName(tool.name));
    const key = JSON.stringify([namespace, tool.name]);
    const qualified = namespace ? namespace+'__'+tool.name : tool.name;
    const name = validName(qualified) ? qualified : 'tool_'+digest(key).toString('hex').slice(0,32);
    requireValue(!names.has(name));
    const custom = tool.type === 'custom';
    const schema = custom ? {
      type:'object', properties:{input:{type:'string',description:'Complete raw input for this tool.'}}, required:['input'],
    } : tool.parameters ?? {type:'object',properties:{}};
    requireValue(object(schema) && schema.type==='object');
    // Nova accepts only type, properties and required at the root of its
    // input schema. Preserve the CLI's strict argument check on the way back.
    const json = adapter==='nova' || adapter==='nova-reasoning'
      ? {type:'object',properties:schema.properties ?? {},...(schema.required && {required:schema.required})}
      : schema;
    const description = [tool.description?.trim() || name,custom && tool.format?.definition].filter(Boolean).join('\n');
    specs.push({toolSpec:{name,description,inputSchema:{json}}});
    names.set(name, {name:tool.name, ...(namespace && {namespace}), custom,schema});
    aliases.set(key,name);
  }
  for (const tool of tools) {
    if (tool.type==='namespace') {
      requireValue(validName(tool.name) && Array.isArray(tool.tools));
      for (const child of tool.tools) add(child, tool.name);
    } else add(tool);
  }
  return { specs, names, aliases };
}

function textBlocks(content) {
  if (typeof content==='string') return content;
  requireValue(Array.isArray(content));
  return content.map(block => {
    requireValue(['input_text','output_text','text'].includes(block.type) && typeof block.text==='string',
      'Only text content is supported by this Bedrock employee adapter.');
    return block.text;
  }).join('\n');
}

function conversation(body, aliases, history, thread) {
  const instructions = [], messages = [];
  if (body.instructions?.trim()) instructions.push(body.instructions);
  function put(role, block) {
    if (messages.at(-1)?.role!==role) messages.push({role,content:[]});
    messages.at(-1).content.push(block);
  }
  requireValue(Array.isArray(body.input));
  for (const item of body.input) {
    if (item.type==='message' || !item.type) {
      const text = textBlocks(item.content);
      if (!text.trim()) continue;
      if (['developer','system'].includes(item.role)) instructions.push(text);
      else {
        requireValue(['user','assistant'].includes(item.role));
        put(item.role,{text});
      }
    } else if (['function_call','custom_tool_call'].includes(item.type)) {
      const name = aliases.get(JSON.stringify([item.namespace,item.name]));
      const input = item.type==='function_call' ? decode(item.arguments) : {input:item.input};
      requireValue(name && validName(item.call_id) && object(input));
      put('assistant',{toolUse:{name,toolUseId:item.call_id,input}});
    } else if (['function_call_output','custom_tool_call_output'].includes(item.type)) {
      requireValue(validName(item.call_id));
      const text = textBlocks(item.output);
      put('user',{toolResult:{toolUseId:item.call_id,content:[{text:text.trim() ? text : '(empty output)'}]}});
    } else if (item.type!=='reasoning') throw new ProtocolError('Unsupported Codex history item for Bedrock Converse.');
  }
  // Some providers require replaying signed reasoning blocks verbatim with tool
  // results. Keep those only in this process, never in the CLI transcript or logs.
  for (const message of messages) {
    if (message.role!=='assistant') continue;
    const id = message.content.find(b=>b.toolUse)?.toolUse.toolUseId;
    const prior = id && history.get(thread+'/'+id);
    if (prior) message.content = prior;
  }
  requireValue(messages[0]?.role==='user' && messages.at(-1).role==='user');
  const schema = body.text?.format?.schema;
  if (schema) instructions.push('Return only a JSON value matching this schema, without Markdown or commentary.\n'+JSON.stringify(schema));
  return {messages, ...(instructions.length && {system:[{text:instructions.join('\n\n')}]})};
}

function outputItems(result,names,history,thread,structured) {
  if (!['end_turn','tool_use','stop_sequence'].includes(result.stopReason)) {
    throw new ProtocolError(result.stopReason==='max_tokens' ?
      'Bedrock reached the output token limit before completing the response.' : 'Bedrock did not complete the response.');
  }
  const blocks = result.output?.message?.content;
  requireValue(Array.isArray(blocks),'Missing Bedrock assistant response.');
  const items = [];
  for (const block of blocks) {
    if (block.reasoningContent) continue;
    if (block.toolUse) {
      const {name,toolUseId,input} = block.toolUse;
      const tool = names.get(name);
      requireValue(tool && validName(toolUseId) && object(input) && (!tool.custom || typeof input.input==='string'),
        'Bedrock returned an invalid or unknown tool call.');
      const {custom,schema,...ref} = tool;
      requireValue(schema.additionalProperties!==false || Object.keys(input).every(k=>Object.hasOwn(schema.properties ?? {},k)),
        'Unexpected argument in a Bedrock tool call.');
      items.push({id:'fc_'+randomUUID(),...ref,call_id:toolUseId,status:'completed',...(custom ?
        {type:'custom_tool_call',input:input.input} : {type:'function_call',arguments:JSON.stringify(input)})});
    } else {
      requireValue(typeof block.text==='string','Unsupported Bedrock output block.');
      if (!block.text.trim()) continue;
      const text = structured ? block.text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1') : block.text;
      items.push({type:'message',id:'msg_'+randomUUID(),role:'assistant',status:'completed',
        content:[{type:'output_text',text,annotations:[]}]});
    }
  }
  const firstCall = items.find(item=>item.call_id);
  requireValue(items.length && Boolean(firstCall)===(result.stopReason==='tool_use'),'Incomplete Bedrock message or tool call.');
  if (firstCall && blocks.some(block=>block.reasoningContent)) {
    if (history.size>=64) history.delete(history.keys().next().value);
    history.set(thread+'/'+firstCall.call_id,blocks);
  }
  return items;
}

function formatUsage(usage) {
  requireValue(Number.isSafeInteger(usage?.inputTokens) && Number.isSafeInteger(usage.outputTokens),
    'Bedrock did not report token usage.');
  const cached = usage.cacheReadInputTokens ?? 0;
  const input = usage.inputTokens+cached+(usage.cacheWriteInputTokens ?? 0);
  return {input_tokens:input,output_tokens:usage.outputTokens,total_tokens:input+usage.outputTokens,
    input_tokens_details:{cached_tokens:cached,cache_write_tokens:usage.cacheWriteInputTokens ?? 0}};
}

function sendResponse(res,model,output,usage,stream) {
  const response = {id:'resp_'+randomUUID(),object:'response',model,status:'completed',output,usage};
  if (!stream) return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(response));
  // Emit only complete tool calls. A truncated or rejected Converse reply must
  // never cause a partial command to be dispatched by the CLI.
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  let sequence = 0;
  function event(type,fields) {
    res.write('event: '+type+'\ndata: '+JSON.stringify({type,sequence_number:sequence++,...fields})+'\n\n');
  }
  event('response.created',{response:{...response,status:'in_progress',output:[]}});
  output.forEach((item,output_index)=>{
    event('response.output_item.added',{output_index,item:{...item,status:'in_progress'}});
    event('response.output_item.done',{output_index,item});
  });
  event('response.completed',{response});
  res.end();
}

function failure(error) {
  // AWS validation errors can quote inputs. Only static messages leave the bridge.
  if (error instanceof ProtocolError) return [400,error.message];
  if (error?.name==='ValidationException' && /tool/i.test(error.message))
    return [400,'Bedrock rejected tool use for this model or tool schema. Choose a model supporting Converse tools.'];
  const messages = {
    ValidationException:[400,'Bedrock rejected this model, configuration or request format.'],
    AccessDeniedException:[403,'Bedrock invocation is not authorized for this model.'],
    ResourceNotFoundException:[404,'Bedrock model or profile unavailable in the worker region.'],
    ThrottlingException:[429,'Bedrock inference throttled.'],
    ModelTimeoutException:[504,'Bedrock inference timed out.'],
  };
  return Object.hasOwn(messages,error?.name) ? messages[error.name] : [502,'Unable to complete Bedrock Converse inference.'];
}

async function parseRequest(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    requireValue(size<=25_000_000,'Bedrock request too large.');
    chunks.push(chunk);
  }
  return decode(Buffer.concat(chunks).toString('utf8'));
}

export async function startConverseBridge({model,region,capability=bedrockCapabilities(model),reasoningEffort,maxTokens=4096,client}) {
  requireValue(typeof model==='string' && model && Number.isSafeInteger(maxTokens) && maxTokens>0);
  const apiKey = randomBytes(32).toString('hex');
  const expected = digest('Bearer '+apiKey);
  // The default AWS chain could select a developer profile on a local machine.
  // Resolve only employee credentials from the task metadata endpoint.
  const runtime = client ?? new BedrockRuntimeClient({region,credentials:()=>fromHttp()(),
    authSchemePreference:['sigv4'],ignoreConfiguredEndpointUrls:true});
  const history = new Map();
  const shutdown = new AbortController();
  const server = createServer({requestTimeout:30_000,headersTimeout:10_000},async (req,res)=>{
    res.setHeader('Cache-Control','no-store');
    if (req.method!=='POST' || req.url!=='/v1/responses') return res.writeHead(404).end();
    if (!timingSafeEqual(expected,digest(req.headers.authorization ?? ''))) return res.writeHead(401).end();
    if (req.headers['content-type']?.split(';')[0]!=='application/json') return res.writeHead(415).end();
    const disconnect = new AbortController();
    res.once('close',()=>disconnect.abort());
    const abortSignal = AbortSignal.any([disconnect.signal,shutdown.signal]);
    try {
      const body = await parseRequest(req);
      requireValue(body?.model===model && !body.previous_response_id,'Model or conversation mismatch.');
      requireValue(!body.tools || Array.isArray(body.tools));
      const {specs,names,aliases} = toolsFor(body.tools ?? [],capability.adapter);
      const thread = req.headers['thread-id'] ?? '';
      const request = conversation(body,aliases,history,thread);
      const additionalModelRequestFields = reasoningFields(model,reasoningEffort,capability);
      // Nova 2 Lite high reasoning manages its own output-token budget.
      const managesBudget = additionalModelRequestFields?.reasoningConfig?.maxReasoningEffort==='high';
      const input = {modelId:model,...request,...(!managesBudget && {inferenceConfig:{maxTokens}}),
        ...(additionalModelRequestFields && {additionalModelRequestFields}),
        ...(specs.length && body.tool_choice!=='none' && {toolConfig:{tools:specs}})};
      const result = await runtime.send(new ConverseCommand(input),{abortSignal});
      if (abortSignal.aborted) return;
      const output = outputItems(result,body.tool_choice==='none' ? new Map() : names,history,thread,Boolean(body.text?.format?.schema));
      sendResponse(res,model,output,formatUsage(result.usage),body.stream!==false);
    } catch (error) {
      if (abortSignal.aborted || res.headersSent) return;
      const [status,message] = failure(error);
      res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify({error:{message,type:'bedrock_converse_error'}}));
    }
  });
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',resolve);
  });
  let closing;
  return {baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',apiKey,close(){
    if (!closing) closing = new Promise(resolve=>{
      shutdown.abort();
      server.close(resolve);
      server.closeAllConnections();
      history.clear();
      if (!client) runtime.destroy();
    });
    return closing;
  }};
}
