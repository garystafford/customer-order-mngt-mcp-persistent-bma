(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const on = (id, fn) => $(id).addEventListener('click', fn);
  const money = cents => new Intl.NumberFormat('en-US', {style:'currency',currency:'USD'}).format(cents/100);
  const date = value => new Date(value).toLocaleDateString('en-US', {month:'short',day:'numeric',year:'numeric',timeZone:'UTC'});
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (label, className, fn) => {
    const b = el('button',className,label);
    b.type = 'button';
    b.addEventListener('click',fn);
    return b;
  };
  const group = (className,...children) => {
    const div = el('div',className);
    div.append(...children);
    return div;
  };
  const states = {
    pending:['Pending','wait'],approved:['Approved','done'],eligible:['Eligible','good'],ineligible:['Ineligible','']
  };
  const badge = order => {
    const [label,color] = states[order.refundStatus] || states[order.eligible ? 'eligible':'ineligible'];
    return el('span','pill '+color,label);
  };
  const preview = [
    ['Eligible','good','The representative checks the order and its refund eligibility.'],
    ['Pending','wait','The representative requests a $450 refund for a damaged monitor.'],
    ['Approved','done','A manager reviews the reason and confirms the $450 refund.']
  ];
  document.querySelectorAll('.example-tabs button').forEach((tab,index,tabs) => {
    tab.addEventListener('click',() => {
      tabs.forEach(other => other.setAttribute('aria-pressed',String(tab===other)));
      const [label,color,description]=preview[index];
      $('progress').textContent = '0'+(index+1)+' / 03';
      $('example-state').textContent = label;
      $('example-state').className = 'pill '+color;
      $('example-note').textContent = description;
    });
  });
  document.querySelectorAll('[data-close]').forEach(b=>b.addEventListener('click',()=>b.closest('dialog').close()));

  let linkedOrder = /^[?#]order=(ORD-[0-9]{4})$/.exec(location.search || location.hash)?.[1];
  let session, selected, pending, filter='all', busy=false, orders=[], events=[], expiry;
  // Account activity is separate from chat history. Only the REST boundary is timed.
  const telemetry = (() => {
    const itemNode = (tag, text, cls) => el(tag, cls, text);
    const labels = {direct:'Direct REST', assistant:'Web assistant', plugin:'MCP tool', sidebar:'Sidebar'};
    const routes = {
      list_orders:'GET /orders', open_orders:'GET /orders', get_order:'GET /orders/{id}',
      request_refund:'POST /orders/{id}/refund', approve_refund:'POST /orders/{id}/approve',
    };
    const paths = {
      direct:[['Orders workspace','Runs a direct request from the web app.'],['Web Lambda','Signs the REST request using your session identity.']],
      assistant:[['Bedrock Managed Agents','Selects the tool for the web assistant.'],['Worker Lambda','Calls the selected tool via MCP.']],
      plugin:[['MCP client','Calls the tool over an authenticated connection.']],
      sidebar:[['Orders sidebar','Calls open_orders via MCP to read the order list without a model call.']],
    };
    const decision = e => e.status === 200 ? 'Allowed' : e.status === 403 ? 'Denied' : 'Error';
    const time = ms => new Date(ms).toLocaleTimeString([], {hourCycle:'h23',hour:'2-digit',minute:'2-digit',second:'2-digit'});
    const source = $('source-filter'), outcome = $('decision-filter'), search = $('trace-filter');
    const panel = $('telemetry-view'), list = $('feed-list'), detail = $('call-detail'), status = $('feed-status');
    let events = [], selected, timer, generation = 0, paused = false, loaded = false, inFlight = false;

    function describe(e) {
      if (e && detail.querySelector('.call-id')?.textContent === e.traceId) return;
      detail.replaceChildren(itemNode('h2','Call details'));
      if (!e) {
        detail.append(itemNode('p','Select a call to inspect its request path, REST time, and trace ID.','muted'));
        return;
      }
      const result = decision(e);
      detail.append(itemNode('code',e.tool,'detail-title'),itemNode('span',result+' · HTTP '+e.status,'result '+result),
        itemNode('span',time(e.timestamp)+' · '+e.durationMs+' ms','detail-time'),itemNode('h3','Request path'));
      const steps = itemNode('ol','','call-path');
      const path = [...paths[e.source]];
      if (e.source !== 'direct') path.push(['MCP Lambda','Validates the tool arguments and signs the REST request.']);
      path.push(['Orders REST API',routes[e.tool]]);
      for (const [name,description] of path) {
        const item = itemNode('li','');
        item.append(itemNode('b',name),itemNode(name === 'Orders REST API' ? 'code' : 'span',description));
        steps.append(item);
      }
      const copy = itemNode('button','Copy ID');
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(e.traceId); copy.textContent = 'Copied'; }
        catch { copy.textContent = 'Select the ID below to copy'; }
      };
      const title = itemNode('div','','feed-head');
      title.append(itemNode('h3','Trace ID'),copy);
      detail.append(steps,title,itemNode('code',e.traceId,'call-id'));
    }

    function render() {
      const query = search.value.trim().toLowerCase();
      const shown = events.filter(e => (!source.value || source.value === e.source)
        && (!outcome.value || outcome.value === decision(e)) && (e.tool.includes(query) || e.traceId.includes(query)));
      // Follow new calls until someone explicitly selects a row.
      const pinned = shown.find(e => e.traceId === selected);
      const current = pinned || shown[0];
      selected = pinned?.traceId;
      const totals = $('feed-totals');
      totals.hidden = $('feed-labels').hidden = !shown.length;
      const countLabel = shown.length === events.length ? events.length : shown.length+' of '+events.length;
      totals.replaceChildren(itemNode('b',countLabel+(events.length === 1 ? ' call' : ' calls')));
      for (const kind of ['Allowed','Denied','Error']) {
        const count = shown.filter(e => decision(e) === kind).length;
        totals.append(itemNode('span',count+' '+(kind === 'Error' && count !== 1 ? 'errors' : kind.toLowerCase()),kind));
      }
      const empty = $('feed-empty');
      empty.hidden = !!shown.length;
      if (loaded) empty.textContent = events.length ? 'No matching calls. Try another filter.'
        : 'No calls yet. Refresh the order list, ask the assistant, or open the Orders sidebar.';
      const focused = list.contains(document.activeElement) ? document.activeElement.dataset.id : null;
      list.replaceChildren();
      for (const e of shown) {
        const row = itemNode('button','','feed-line');
        row.dataset.id = e.traceId;
        row.setAttribute('aria-pressed',String(e === current));
        row.append(itemNode('span',time(e.timestamp)),itemNode('span',labels[e.source],'origin origin-'+e.source),
          itemNode('code',e.tool),itemNode('span',decision(e)+' '+e.status,'result '+decision(e)),itemNode('span',e.durationMs+' ms'));
        row.onclick = () => {
          selected = e.traceId;
          for (const other of list.children) other.setAttribute('aria-pressed',String(other === row));
          describe(e);
          if (matchMedia('(max-width: 960px)').matches) detail.scrollIntoView({block:'nearest'});
        };
        list.append(row);
        if (focused === e.traceId) row.focus({preventScroll:true});
      }
      describe(current);
    }

    async function refreshFeed() {
      clearTimeout(timer);
      if (inFlight || panel.hidden || document.hidden || !session) return;
      const version = generation;
      inFlight = $('refresh-feed').disabled = true;
      try {
        const response = await fetch('/api/telemetry', {
          cache:'no-store', credentials:'same-origin', signal:AbortSignal.timeout(10000),
          headers:{'X-CSRF-Token':session.csrf},
        });
        if (version !== generation) return;
        if (response.status === 401) return signedOut('Session changed or expired. Sign in again to continue.');
        if (!response.ok) throw new Error('Telemetry unavailable');
        const data = await response.json();
        if (!Array.isArray(data.events)) throw new Error('Unexpected telemetry response');
        if (version !== generation) return;
        const changed = !loaded || JSON.stringify(data.events) !== JSON.stringify(events);
        events = data.events;
        loaded = true;
        if (changed) render();
        status.textContent = paused ? 'Paused' : 'Live · every 5s';
        status.className = paused ? '' : 'live';
      } catch {
        if (version !== generation) return;
        status.className = '';
        status.textContent = loaded ? 'Refresh failed · showing previous calls' : 'Telemetry unavailable';
        if (!loaded) $('feed-empty').textContent = 'Could not load recent calls. Try refreshing.';
      } finally {
        if (version === generation) {
          inFlight = $('refresh-feed').disabled = false;
          if (!paused && !document.hidden) timer = setTimeout(refreshFeed,5000);
        }
      }
    }

    function navigate() {
      generation++;
      clearTimeout(timer);
      inFlight = paused = loaded = false;
      events = [];
      selected = undefined;
      const open = Boolean(session) && location.hash === '#telemetry';
      $('workspace').hidden = !session || open;
      panel.hidden = !open;
      $('activity-link').hidden = open;
      source.value = outcome.value = search.value = '';
      $('refresh-feed').disabled = false;
      $('pause-feed').textContent = 'Pause';
      status.className = status.textContent = '';
      $('feed-empty').textContent = 'Loading recent calls…';
      if (open) {
        render();
        refreshFeed();
      } else {
        list.replaceChildren();
        detail.replaceChildren();
        $('feed-totals').replaceChildren();
      }
    }
    $('refresh-feed').onclick = refreshFeed;
    $('pause-feed').onclick = () => {
      paused = !paused;
      $('pause-feed').textContent = paused ? 'Resume' : 'Pause';
      clearTimeout(timer);
      status.className = '';
      status.textContent = paused ? 'Paused' : 'Refreshing…';
      if (!paused) refreshFeed();
    };
    source.onchange = outcome.onchange = search.oninput = render;

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) clearTimeout(timer);
      else if (!paused && !panel.hidden) refreshFeed();
    });
    return {navigate};
  })();
  let deferredList = false;
  window.addEventListener('hashchange', () => {
    if (!session) return;
    telemetry.navigate();
    window.scrollTo(0,0);
    if (deferredList && !$('workspace').hidden) {
      deferredList = false;
      refresh();
    }
  });

  function notice(message='',failed=false) {
    $('notice').hidden = !message;
    $('notice').className = failed ? 'bad' : '';
    $('notice').textContent = message;
  }
  // Share only a notification. Each tab verifies its own session with the server.
  let tabs, checkNumber=0;
  try { tabs=new BroadcastChannel('customer-orders-session'); } catch {}
  function signedOut(message='') {
    ++checkNumber;
    clearTimeout(expiry);
    session=selected=pending=null;
    telemetry.navigate();
    delete window.customerOrders;
    orders=[]; events=[];
    document.querySelectorAll('dialog[open]').forEach(d=>d.close());
    ['detail','orders','event-list','confirm-summary'].forEach(id=>$(id).replaceChildren());
    $('query').value='';
    $('signed-in').hidden=$('workspace').hidden=$('startup').hidden=true;
    $('welcome').hidden=false;
    if (linkedOrder) $('login').href='/auth/login?order='+linkedOrder;
    notice(message, Boolean(message));
    window.dispatchEvent(new Event('customer-orders-logout'));
    document.body.classList.remove('checking-session');
  }

  const switched='Your sign-in changed. Refresh to open the current account.';
  async function recheck() {
    const active=session;
    if (!active) return;
    const attempt=++checkNumber;
    // Suppress the previous view until this tab verifies the cookie again.
    document.body.classList.add('checking-session');
    if (document.hidden) return;
    try {
      const response=await fetch('/api/me',{cache:'no-store',signal:AbortSignal.timeout(10000)});
      const user=response.ok ? await response.json() : null;
      if (session!==active || attempt!==checkNumber) return;
      if (!user || user.csrf!==active.csrf || user.group!==active.group ||
          !(user.expiresAt*1000>Date.now())) return signedOut(switched);
      document.body.classList.remove('checking-session');
    } catch {
      if (session===active && attempt===checkNumber)
        signedOut('Unable to verify your session. Refresh to retry.');
    }
  }
  tabs?.addEventListener('message',({data})=>{
    if (data==='logout' && session) signedOut('Signed out in another tab.');
    if (data==='check') recheck();
  });
  document.addEventListener('visibilitychange',recheck);
  window.addEventListener('focus',()=>{
    if (!document.hidden && !document.body.classList.contains('checking-session')) recheck();
  });
  async function post(url,body={}) {
    const active=session;
    if (!active) throw new Error('Sign in again to continue.');
    let response;
    try {
      response=await fetch(url,{
        method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':active.csrf},
        body:JSON.stringify(body),cache:'no-store',signal:AbortSignal.timeout(30000)
      });
    } catch { throw new Error('Connection interrupted. Refresh to check the latest order status.'); }
    const data=await response.json().catch(()=>null);
    if (active!==session) throw new Error('Session expired.');
    if (response.status===401 || (response.status===403 && data?.error==='CSRF')) {
      signedOut(response.status===401 ? 'Your session expired. Sign in again to continue.' : switched);
      throw new Error('Session changed.');
    }
    if (!response.ok || !data) throw new Error(data?.message || 'Service unavailable. Please try again.');
    return data;
  }
  function log(name,orderId,status,traceId,source) {
    if (!session) return;
    events.unshift({
      name,orderId,status,source,
      time:new Date().toLocaleTimeString('en-US'),
      traceId:typeof traceId==='string' && /^[a-zA-Z0-9_=-]{1,100}$/.test(traceId) ? traceId : ''
    });
    if (events.length>60) events.pop();
    $('activity-count').textContent=events.length;
    if ($('events').open) renderEvents();
  }
  function renderEvents() {
    const list=$('event-list');
    list.replaceChildren();
    for (const e of events) {
      const row=el('article');
      const failure=!e.status || e.status>=400;
      const status=!e.status?'Unavailable':e.status===403?'403 · Denied':String(e.status);
      row.append(group('between',el('strong','',e.name),el('span','pill '+(failure?'failed':'good'),status)),
        el('p','',[e.source,e.orderId,e.time].filter(Boolean).join(' · ')));
      if (e.traceId) row.append(el('p','mono','Trace '+e.traceId));
      list.append(row);
    }
  }
  on('activity',()=>{renderEvents();$('events').showModal();});
  async function directAction(name,args={}) {
    let result;
    try {
      result=await post('/api/tool',{name,arguments:args});
    } catch(e) {
      log(name,args.orderId,null,null,'Orders REST API connection');
      throw e;
    }
    log(result.route || name,result.route ? undefined : args.orderId,result.status,result.traceId,'Web → Orders REST API');
    if (result.isError || result.status>=400) {
      if (name==='approve_refund' && result.status===403 && session.group==='Representatives')
        throw new Error('Approval denied (403). Only a manager can approve this request. The refund remains pending.');
      throw new Error(result.data?.message || 'Request denied. Check Activity for details.');
    }
    return result.data;
  }
  async function action(fn) {
    if (!session || busy) return;
    busy=true;
    notice();
    $('workspace').setAttribute('aria-busy','true');
    $('reset-demo').disabled=$('reload').disabled=$('approve').disabled=true;
    document.querySelectorAll('#detail button,#orders button').forEach(b=>b.disabled=true);
    try { await fn(); }
    catch(e) {
      if (session) {
        notice(e.message || 'Unable to complete this action.',true);
        $('notice').scrollIntoView({block:'nearest'});
      }
    } finally {
      busy=false;
      $('workspace').removeAttribute('aria-busy');
      $('reset-demo').disabled=$('reload').disabled=$('approve').disabled=false;
      document.querySelectorAll('#detail button,#orders button').forEach(b=>b.disabled=false);
    }
  }
  function renderList() {
    const query=$('query').value.trim().toLowerCase();
    const rows=orders.filter(o=>(filter==='all'||filter===o.refundStatus) &&
      [o.customer,o.item,o.id].some(field=>field.toLowerCase().includes(query)));
    const list=$('orders');
    list.replaceChildren();
    for (const o of rows) {
      const row=button('','record',()=>action(async()=>{
        const {order}=await directAction('get_order',{orderId:o.id});
        show(order);
        if (matchMedia('(max-width:780px)').matches) $('detail').focus();
      }));
      row.disabled=busy;
      row.setAttribute('aria-current',String(selected?.id===o.id));
      const label=el('div','',o.customer);
      label.append(el('small','',o.id+' · '+o.item));
      row.append(label,badge(o),el('b','',money(o.amountCents)));
      list.append(row);
    }
    if (!rows.length) list.append(el('p','empty',orders.length?'No matching orders. Try another search or filter.':'No orders are available.'));
  }
  $('query').addEventListener('input',renderList);
  document.querySelectorAll('[data-filter]').forEach((btn,_,all)=>btn.addEventListener('click',()=>{
    filter=btn.dataset.filter;
    all.forEach(t=>t.setAttribute('aria-pressed',String(t===btn)));
    renderList();
  }));
  function show(o) {
    selected=o;
    const panel=$('detail');
    panel.replaceChildren();
    if (o) {
      orders=orders.map(row=>row.id===o.id ? o : row);
      const dl=el('dl');
      const add=(label,value)=>dl.append(group('between',el('dt','',label),el('dd','',value)));
      add('Order date',date(o.date));
      add('Delivery',o.status);
      add('Order total',money(o.amountCents));
      if (o.requestedAt) add('Refund requested',date(o.requestedAt));
      if (o.approvedAt) add('Refund approved',date(o.approvedAt));
      panel.append(group('between',el('span','mono',o.id),badge(o)),el('h2','',o.customer),el('div','item',o.item),dl);
      if (o.refundStatus==='pending') {
        const manager=session.group==='Managers';
        panel.append(el('h3','','Awaiting manager approval'),
          el('p','refund-note','Reason · '+(o.refundReason || 'No reason provided')));
        if (manager) panel.append(button('Review refund · '+money(o.amountCents),'btn solid',()=>{
          pending={orderId:o.id,resetId:o.resetId,amountCents:o.amountCents};
          $('confirm-summary').textContent=money(o.amountCents)+' · '+o.customer+' · '+o.id+' · '+o.item;
          $('confirmation').showModal();
        }));
        else panel.append(el('p','','Only a manager can approve. Try the action to see how the API enforces this rule.'),
          button('Test approval as representative','btn quiet',()=>action(async()=>{
            const {order}=await directAction('approve_refund',{orderId:o.id});
            show(order);
            notice('Unexpected approval. Check the access policy.',true);
          })));
      } else if (o.refundStatus==='approved') {
        panel.append(el('h3','','Refund approved'),el('p','refund-note','Reason · '+(o.refundReason || 'No reason provided')));
      } else if (o.eligible) {
        const form=el('form');
        const label=el('label','reason','Reason for refund');
        const reason=el('input');
        reason.placeholder='e.g. Damaged on arrival';
        reason.maxLength=240;
        reason.required=true;
        reason.autocomplete='off';
        label.append(reason);
        const request=el('button','btn solid','Request refund · '+money(o.amountCents));
        request.type='submit';
        form.append(el('h3','','Request a refund'),label,request);
        form.addEventListener('submit',event=>{
          event.preventDefault();
          const text=reason.value.trim();
          if (!text) { reason.focus(); return; }
          action(async()=>{
            const {order}=await directAction('request_refund',{orderId:o.id,reason:text});
            show(order);
            notice('Refund requested for '+o.id+'. Sign in as a manager to review the request.');
          });
        });
        panel.append(form);
      } else panel.append(el('h3','','Refund unavailable'),el('p','','This order does not qualify for a refund.'));
    } else panel.append(el('p','empty','No order selected.'));
    renderList();
    window.dispatchEvent(new Event('customer-orders-selected'));
  }
  $('confirm-form').addEventListener('submit',event=>{
    event.preventDefault();
    const decision=pending;
    $('confirmation').close();
    if (!decision || decision.orderId!==selected?.id) return;
    action(async()=>{
      const {confirmationId}=await post('/api/confirm',decision);
      log('Manager confirmation',decision.orderId,200,null,'Web application');
      const {order}=await directAction('approve_refund',{orderId:decision.orderId,confirmationId});
      show(order);
      notice('Approved '+money(order.amountCents)+' for '+order.id+'.');
    });
  });
  $('confirmation').addEventListener('close',()=>{pending=null;});
  function refresh() {
    return action(async()=>{
      const {orders:rows}=await directAction('list_orders');
      if (!Array.isArray(rows)) throw new Error('Unexpected orders response.');
      orders=rows;
      if (linkedOrder) {
        // A link can only select an order already visible to this account.
        const match=rows.find(o=>o.id===linkedOrder);
        linkedOrder=undefined;
        history.replaceState(null,'',location.pathname);
        show(match);
        if (!match) notice('This order is unavailable for the signed-in account.',true);
        return;
      }
      show(rows.find(o=>o.id===(selected?.id || 'ORD-1042')) || rows[0]);
    });
  }
  on('reload',refresh);
  on('reset-demo',()=>{
    if (!busy && session?.group==='Managers') $('reset-dialog').showModal();
  });
  on('reset-confirm',()=>{
    $('reset-dialog').close();
    action(async()=>{
      const {restored}=await post('/api/reset',{confirm:'RESET'});
      if (!Number.isSafeInteger(restored) || restored<1) throw new Error('Reset not verified. Refresh to check order status.');
      // Discard old selections, activity and conversation without ending the session.
      try { sessionStorage.setItem('customer-orders-reset','done'); } catch {}
      location.reload();
    });
  });
  on('logout',async()=>{
    $('logout').disabled=true;
    try {
      const {url}=await post('/auth/logout');
      signedOut();
      tabs?.postMessage('logout');
      const target=new URL(url);
      if (target.protocol==='https:' && target.hostname.endsWith('.amazoncognito.com')) location.replace(target.href);
    } catch(e) { if(session) notice(e.message,true); }
    finally { $('logout').disabled=false; }
  });
  window.addEventListener('pageshow',e=>{if(e.persisted) location.reload();});
  async function start() {
    try {
      const response=await fetch('/api/me',{cache:'no-store',signal:AbortSignal.timeout(15000)});
      if (response.status===401) return signedOut();
      if (!response.ok) throw new Error();
      const data=await response.json();
      if (!['Managers','Representatives'].includes(data.group) || !data.csrf || !(data.expiresAt*1000>Date.now())) throw new Error();
      session=data;
      if (document.hidden) document.body.classList.add('checking-session');
      tabs?.postMessage('check');
      $('reset-demo').hidden=data.group!=='Managers';
      $('startup').hidden=$('welcome').hidden=true;
      $('signed-in').hidden=false;
      telemetry.navigate();
      $('role').textContent=data.group==='Managers'?'Manager':'Representative';
      $('orders').append(el('p','empty','Loading orders…'));
      expiry=setTimeout(()=>signedOut('Your session expired. Sign in again to continue.'),data.expiresAt*1000-Date.now());
      // A separate telemetry tab should not generate a list_orders event just by opening.
      deferredList = $('workspace').hidden;
      if (!deferredList) await refresh();
      let restored=false;
      try {
        restored=sessionStorage.getItem('customer-orders-reset')==='done';
        sessionStorage.removeItem('customer-orders-reset');
      } catch {}
      if (session?.group==='Managers' && orders.length && restored) {
        notice('Demo orders restored. Ask other users to refresh their order list.');
      }
      if(!session) return;
      if(!orders.length) renderList();
      window.customerOrders={refresh,getSelectedOrder:()=>selected,getSession:()=>session};
      window.dispatchEvent(new Event('customer-orders-ready'));
    } catch {signedOut('Unable to check your session. Refresh to retry or sign in again.');}
  }
  start();
})();


/* Architecture presentation */
;(() => {
  const byId = id => document.getElementById(id);
  const dialog = byId('arch');
  if (!dialog) return;
  const get = id => byId('av-' + id);
  const frame = get('frame'), progress = get('progress');
  const tabs = [...dialog.querySelectorAll('.av-tabs button')];
  const modes = [...get('mode').children];
  const clients = [...get('client').querySelectorAll('button')];
  const charts = {
    web: ['web-architecture', 'web-direct', 'web-request'],
    work: ['work-architecture', 'work-oauth', 'work-sidebar'],
    codex: ['codex-architecture', 'codex-oauth'],
    security: ['authorization'],
    telemetry: ['telemetry'],
  };
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let tab = tabs[0], client = clients[0], mode = 0, svg, name, zoom = 1, x = 0, y = 0, drag;
  let paths = [], dot, band, step = 0, fraction = 0, raf = 0, last = 0;
  const clamp = (v, max) => Math.max(-max, Math.min(max, v));

  function layout() {
    if (!dialog.open || !svg) return;
    const {width, height} = svg.viewBox.baseVal;
    const w = frame.clientWidth, h = frame.clientHeight;
    const scale = Math.max(.01, Math.min((w-20)/width, (h-20)/height)) * zoom;
    x = clamp(x, Math.max(0,(scale*width-w)/2));
    y = clamp(y, Math.max(0,(scale*height-h)/2));
    svg.style.width = width * scale + 'px';
    svg.style.height = height * scale + 'px';
    svg.style.transform = 'translate('+x+'px,'+y+'px)';
    frame.style.cursor = zoom > 1 ? 'grab' : 'default';
    get('fit').textContent = zoom === 1 ? 'Fit' : Math.round(zoom*100)+'%';
    get('out').disabled = zoom <= 1;
    get('in').disabled = zoom >= 6;
  }
  function resize(value, ox=0, oy=0) {
    const next = Math.max(1,Math.min(6,value));
    x = ox + (x-ox)*next/zoom;
    y = oy + (y-oy)*next/zoom;
    zoom = next;
    layout();
  }
  new ResizeObserver(layout).observe(frame);
  get('fit').onclick = () => resize(1);
  get('in').onclick = () => resize(zoom*1.25);
  get('out').onclick = () => resize(zoom/1.25);
  frame.addEventListener('wheel', event => {
    event.preventDefault();
    const r = frame.getBoundingClientRect();
    resize(zoom*Math.exp(-event.deltaY*.002),event.clientX-r.left-r.width/2,event.clientY-r.top-r.height/2);
  }, {passive:false});
  frame.onpointerdown = e => {
    if (zoom <= 1 || e.button !== 0) return;
    frame.setPointerCapture(e.pointerId);
    drag = [e.clientX-x,e.clientY-y];
  };
  frame.onpointermove = e => {
    if (drag && frame.hasPointerCapture(e.pointerId)) {
      x = e.clientX-drag[0]; y = e.clientY-drag[1]; layout();
    }
  };
  frame.onlostpointercapture = () => {drag = null};
  frame.onkeydown = e => {
    const delta = {ArrowUp:[0,45],ArrowDown:[0,-45],ArrowLeft:[45,0],ArrowRight:[-45,0]}[e.key];
    if (delta) {e.preventDefault(); x+=delta[0]; y+=delta[1]; layout()}
  };
  function pause() {
    cancelAnimationFrame(raf);
    raf = 0;
    get('play').textContent = fraction >= 1 ? 'Replay' : 'Play';
  }
  function draw() {
    const path = paths[step];
    const point = path.getPointAtLength(path.getTotalLength() * Math.min(1, fraction*1.35));
    dot.setAttribute('cx',point.x);
    dot.setAttribute('cy',point.y);
    dot.setAttribute('opacity',reduced.matches ? 0 : Math.max(0,Math.min(1,fraction*12,(.78-fraction)*12)));
  }
  function seek(index) {
    step = Math.max(0,Math.min(paths.length-1,index));
    fraction = 0;
    const path = paths[step], color = path.getAttribute('stroke');
    band.setAttribute('y',path.getPointAtLength(0).y-24);
    band.setAttribute('fill',color);
    dot.setAttribute('fill',color);
    let labelNode = path.nextElementSibling.nextElementSibling;
    if (labelNode.localName === 'rect') labelNode = labelNode.nextElementSibling;
    const label = labelNode.textContent;
    get('caption').textContent = (step+1)+' / '+paths.length+'   ·   '+label;
    progress.value = step;
    get('back').disabled = !step;
    get('next').disabled = step===paths.length-1;
    get('play').textContent = raf ? 'Pause' : 'Play';
    draw();
  }
  function tick(now) {
    fraction += Math.min(100,now-last)*Number(get('speed').value)/1850;
    last = now;
    if (fraction >= 1) {
      if (step === paths.length-1) {draw();pause();return}
      seek(step+1);
    }
    draw();
    raf = requestAnimationFrame(tick);
  }
  function toggle() {
    if (raf) return pause();
    if (fraction >= 1) seek(0);
    last = performance.now();
    get('play').textContent = 'Pause';
    raf = requestAnimationFrame(tick);
  }
  get('play').onclick = toggle;
  get('back').onclick = () => {pause();seek(step-1)};
  get('next').onclick = () => {pause();seek(step+1)};
  progress.oninput = () => {pause();seek(Number(progress.value))};
  // Keep live data out of the downloadable diagram. The chat reference belongs to the app.
  function showAgent() {
    const current = dialog.open && name === 'web-architecture' ? window.customerOrders?.getSession() : null;
    const agent = current?.bedrockAgent;
    get('agent').hidden = !current;
    const show = (key, value) => {
      get(key).textContent = current ? (typeof value === 'string' && value.trim() ? value : 'Unavailable') : '';
    };
    show('agent-name', agent?.name);
    show('agent-id', agent?.id);
    show('agent-model', agent?.model);
    show('chat-id', current?.chatId);
    show('chat-state', !current?.chatId ? 'Unavailable'
      : current.chatInterrupted ? 'Interrupted'
      : current.replyPending ? 'Waiting for reply'
      : current.hasConversation ? 'Active' : 'Awaiting first message');
  }
  window.addEventListener('chat-state', showAgent);
  window.addEventListener('customer-orders-ready', showAgent);
  function render() {
    pause();
    const view = tab.dataset.view;
    const plugin = view === 'plugin';
    const diagrams = charts[plugin ? client.dataset.client : view];
    if (mode >= diagrams.length) mode = 0;
    const work = plugin && client.dataset.client === 'work';
    modes[1].textContent = work ? 'Chat request' : plugin ? 'Request flow' : 'Direct request';
    modes[2].textContent = work ? 'ChatGPT sidebar' : 'Assistant request';
    modes[2].hidden = diagrams.length < 3;
    get('client').hidden = !plugin;
    get('mode').hidden = diagrams.length === 1;
    tabs.forEach(b => b.setAttribute('aria-pressed', String(b === tab)));
    clients.forEach(b => b.setAttribute('aria-pressed', String(b === client)));
    modes.forEach((b,i) => b.setAttribute('aria-pressed', String(i === mode)));
    name = diagrams[mode];
    showAgent();
    svg = get(name).content.firstElementChild.cloneNode(true);
    frame.replaceChildren(svg);
    paths = [...svg.querySelectorAll('[data-flow-step]')];
    dialog.querySelector('.av-controls').hidden = !paths.length;
    if (paths.length) {
      const shape = (tag, attrs) => {
        const node = document.createElementNS(svg.namespaceURI,tag);
        for (const [k,v] of Object.entries(attrs)) node.setAttribute(k,v);
        return node;
      };
      band = shape('rect',{x:16,width:svg.viewBox.baseVal.width-32,height:32,rx:7,opacity:.09});
      paths[0].before(band);
      dot = shape('circle',{r:5,stroke:'white','stroke-width':1.5});
      svg.append(dot);
      progress.max = paths.length-1;
      seek(0);
      if (!reduced.matches) toggle();
    }
    resize(1);
  }
  tabs.forEach(b => b.onclick = () => {if (tab !== b) mode = 0; tab = b; render()});
  clients.forEach(b => b.onclick = () => {client = b; render()});
  modes.forEach((b,i)=>b.onclick=()=>{mode=i;render()});
  get('save').onclick = () => {
    const source = get(name).content.firstElementChild;
    const data = new XMLSerializer().serializeToString(source);
    const a = document.createElement('a');
    a.download = document.title.toLowerCase().replaceAll(' ','-')+'-'+name+'.svg';
    a.href = URL.createObjectURL(new Blob([data],{type:'image/svg+xml'}));
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),30000);
  };
  get('full').hidden = !document.fullscreenEnabled;
  // A modal dialog cannot itself enter the Fullscreen API.
  let entered = false;
  get('full').onclick = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else {await document.documentElement.requestFullscreen();entered=true}
    } catch {get('full').hidden=true}
  };
  dialog.onkeydown = e => {
    if (e.key==='+' || e.key==='=') resize(zoom*1.25);
    if (e.key==='-') resize(zoom/1.25);
    if (e.key==='0') resize(1);
  };
  get('close').onclick = () => dialog.close();
  dialog.onclose = () => {
    pause();
    showAgent();
    if (entered && document.fullscreenElement) document.exitFullscreen().catch(()=>{});
    entered=false;
  };
  const open = byId('arch-open');
  open.onclick = () => {dialog.showModal();render()};
  const logout = byId('logout');
  function sync() {
    if (open.hidden !== logout.hidden) open.hidden = logout.hidden;
    if (dialog.open && (logout.hidden || logout.closest('[hidden]'))) dialog.close();
  }
  new MutationObserver(sync).observe(logout.closest('header'),{attributes:true,subtree:true,attributeFilter:['hidden']});
  sync();
})();
