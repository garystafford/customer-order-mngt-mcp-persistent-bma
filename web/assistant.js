(() => {
  'use strict';
  const $=id=>document.getElementById(id);
  const make=(tag,style,text)=>{
    const n=document.createElement(tag);
    n.className=style;
    if (text) n.textContent=text;
    return n;
  };
  const scroll=()=>{ $('conversation').scrollTop=$('conversation').scrollHeight; };
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const selected=()=>window.customerOrders?.getSelectedOrder();
  let running=false, controller;
  const interrupted='This chat was interrupted. Choose New chat to continue.';
  function clearChat(resuming=false) {
    $('prompt').value='';
    $('prompt').setCustomValidity('');
    $('chat-status').textContent='';
    const welcome=$('agent-start');
    welcome.hidden=false;
    welcome.querySelector('h3').textContent=resuming?'Continue your conversation':'What would you like to check?';
    $('chat-resumed').hidden=!resuming;
    $('conversation').replaceChildren(welcome);
  }
  function context() {
    const order=selected();
    $('agent-context').textContent=order?'Selected order · '+order.id+' · '+order.customer:'';
    $('ask-review').hidden=!order;
    $('ask-refund').hidden=!order || !order.eligible || order.refundStatus!=='none';
    const session=window.customerOrders?.getSession();
    const blocked=running||!session?.chatId;
    $('new-chat').disabled=blocked;
    for(const id of ['ask-summary','ask-review','ask-refund','ask-submit','prompt']) $(id).disabled=blocked||session.chatInterrupted;
  }
  function draft(message) {
    $('prompt').value=message;
    $('prompt').focus();
  }
  $('ask-summary').onclick=()=>draft('Summarize all the orders I can access and flag any pending refunds.');
  $('ask-review').onclick=()=>{
    const order=selected();
    if(order) draft('Review '+order.id+'. What is its delivery status and does it qualify for a refund?');
  };
  $('ask-refund').onclick=()=>{
    const order=selected();
    if(order) draft('Request a refund for '+order.id+'. Reason: ');
  };
  $('agent-close').onclick=()=>$('agent').close();
  async function chatPost(path,session,body,signal) {
    const reply=await fetch(path,{method:'POST',cache:'no-store',signal,
      headers:{'Content-Type':'application/json','X-CSRF-Token':session.csrf},
      body:JSON.stringify({...body,chatId:session.chatId})});
    if(reply.status===401 || reply.status===403) { location.reload(); return; }
    if(reply.status===409) {
      const {error}=await reply.json();
      if(error==='CHAT_CHANGED') { location.reload(); return; }
      if(error==='CHAT_INTERRUPTED') {
        session.chatInterrupted=true;
        $('chat-status').textContent=interrupted;
      }
    }
    return reply;
  }
  $('new-chat').onclick=async()=>{
    const session=window.customerOrders?.getSession();
    if (!session?.chatId || running) return;
    running=true;
    context();
    controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),30000);
    $('chat-status').textContent='Starting a new chat…';
    try {
      const reply=await chatPost('/api/chat/new',session,{},controller.signal);
      if (!reply) return;
      if(reply.status===429) {
        $('chat-status').textContent='Wait for the current reply before starting a new chat.';
        return;
      }
      if(!reply.ok) throw new Error();
      const {chatId}=await reply.json();
      if(!chatId || typeof chatId!=='string' || chatId===session.chatId) throw new Error();
      if(window.customerOrders?.getSession()!==session) return;
      Object.assign(session,{chatId,hasConversation:false,chatInterrupted:false});
      clearChat();
    } catch {
      if(window.customerOrders?.getSession()===session)
        $('chat-status').textContent='Could not verify the new chat. Refresh the page and try again.';
    } finally {
      clearTimeout(timer);
      running=false;
      window.dispatchEvent(new Event('chat-state'));
      if(window.customerOrders) {
        context();
        if($('agent').open) $('prompt').focus();
      }
    }
  };
  function init() {
    if ($('agent-launch')) return;
    const session=window.customerOrders.getSession();
    clearChat(session.hasConversation && !session.chatInterrupted);
    if(!session.chatId) $('chat-status').textContent='Refresh the page to connect to the assistant.';
    else if(session.chatInterrupted) $('chat-status').textContent=interrupted;
    const launch=make('button','btn solid','Ask assistant');
    launch.id='agent-launch';
    launch.onclick=()=>{
      context();
      $('agent').showModal();
      scroll();
      if(!running) $(session.chatInterrupted?'new-chat':'prompt').focus({preventScroll:true});
    };
    $('assistant-toggle').append(launch);
    context();
  }
  window.addEventListener('customer-orders-ready',init);
  if(window.customerOrders) init();
  window.addEventListener('customer-orders-selected',context);
  window.addEventListener('customer-orders-logout',()=>{
    controller?.abort();
    $('agent').close();
    clearChat();
    $('assistant-toggle').replaceChildren();
    $('agent-context').textContent='';
  });
  function trail(answer,job) {
    const rows=Array.isArray(job.traces)?job.traces:[];
    const tools=Array.isArray(job.tools)?job.tools:[];
    const details=make('details','agent-trail');
    const safeName=/^[a-z0-9._-]{1,110}$/i;
    const entries=rows.length?rows:tools.map(tool=>({tool}));
    const valid=entries.filter(row=>typeof row?.tool==='string'&&safeName.test(row.tool));
    if (!valid.length) return;
    details.append(make('summary','',valid.length===1?'1 MCP tool call':valid.length+' MCP tool calls'));
    for (const {tool,traceId,status} of valid.slice(0,24)) {
      const row=make('div','between');
      row.append(make('code','',tool));
      if (Number.isInteger(status)&&status>=100&&status<=599)
        row.append(make('span','pill '+(status>=400?'failed':'good'),String(status)+(status===403?' · Denied':'')));
      details.append(row);
      if(typeof traceId==='string'&&/^[a-zA-Z0-9_=-]{1,100}$/.test(traceId))
        details.append(make('small','mono','Trace '+traceId));
    }
    answer.append(details);
  }
  function text(answer,raw) {
    answer.replaceChildren();
    for(const segment of String(raw).split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g)){
      if(segment.startsWith('**')&&segment.endsWith('**')) answer.append(make('strong','',segment.slice(2,-2)));
      else if(segment.startsWith('`')&&segment.endsWith('`')) answer.append(make('code','',segment.slice(1,-1)));
      else answer.append(document.createTextNode(segment));
    }
  }
  $('prompt').onkeydown=e=>{
    if (e.key==='Enter' && !e.shiftKey && !e.isComposing && !running && !matchMedia('(pointer: coarse)').matches) {
      e.preventDefault();$('ask').requestSubmit();
    }
  };
  $('ask').onsubmit=async e=>{
    e.preventDefault();
    const message=$('prompt').value.trim(), session=window.customerOrders?.getSession(), orderId=selected()?.id;
    if (!message || !session?.chatId || session.chatInterrupted || running || message.length>1500) return;
    if (session.expiresAt <= Date.now()/1000 + 210) {
      $('prompt').setCustomValidity('Your session is about to expire. Sign out and sign in again to ask the assistant.');
      $('prompt').reportValidity();
      $('prompt').oninput=()=>$('prompt').setCustomValidity('');
      return;
    }
    if (/reason:$/i.test(message)) {
      $('prompt').setCustomValidity('Please add a reason before sending.');
      $('prompt').reportValidity();
      $('prompt').oninput=()=>$('prompt').setCustomValidity('');
      return;
    }
    running=true;
    session.replyPending=true;
    context();
    controller=new AbortController();
    const signal=controller.signal;
    $('prompt').value='';
    $('agent-start').hidden=true;
    $('chat-status').textContent='';
    const question=make('div','agent-question',message);
    const response=make('div','agent-response');
    const content=make('div','','Starting the agent…');
    response.append(make('div','eyebrow','Order assistant'),content);
    $('conversation').append(question,response);
    scroll();
    const deadline=Date.now()+240000;
    const timer=setTimeout(()=>controller.abort(),240000);
    try {
      const start=await chatPost('/api/chat',session,{message,orderId},signal);
      if(!start) return;
      if(session.chatInterrupted) {
        content.textContent='The assistant could not process this message.';
        return;
      }
      if(!start.ok) {
        content.className='agent-alert';
        content.textContent=start.status===429?'The agent is busy. Try again shortly.':'The assistant is unavailable. You can still use the orders workspace.';
        return;
      }
      const {jobId}=await start.json();
      if(typeof jobId!=='string'||!/^[a-zA-Z0-9_-]{1,160}$/.test(jobId)) throw new Error();
      content.textContent='Reviewing your request with Bedrock Managed Agents…';
      while(!signal.aborted && Date.now()<deadline) {
        await wait(1800);
        const result=await fetch('/api/chat/'+encodeURIComponent(jobId),{cache:'no-store',signal});
        if (result.status===401 || result.status===404) {location.reload();return;}
        if (!result.ok) throw new Error();
        const job=await result.json();
        if(job.status==='running') continue;
        if(job.status==='completed') {
          session.hasConversation=true;
          text(content,job.answer || 'The agent completed the run without a written reply.');
        } else if(job.status==='failed') {
          content.className='agent-alert';
          content.textContent='The agent could not finish this request. Check the latest order status before retrying.';
          if(job.chatInterrupted) {
            session.chatInterrupted=true;
            $('chat-status').textContent=interrupted;
          }
        } else throw new Error();
        trail(response,job);
        await window.customerOrders?.refresh();
        return;
      }
      throw new Error();
    } catch {
      content.className='agent-alert';
      content.textContent='The run could not be verified. Refresh the order before trying again.';
    } finally {
      clearTimeout(timer);
      running=false;
      session.replyPending=false;
      window.dispatchEvent(new Event('chat-state'));
      if (window.customerOrders) {
        context();
        response.scrollIntoView({block:'nearest'});
        if ($('agent').open) $(session.chatInterrupted?'new-chat':'prompt').focus({preventScroll:true});
      }
    }
  };
})();
