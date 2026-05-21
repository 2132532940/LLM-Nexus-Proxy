const NAV=[
  {id:'dashboard',label:'仪表盘',icon:'◉',href:'/'},
  {id:'providers',label:'供应商',icon:'⬡',href:'/providers.html'},
  {id:'keystats',label:'密钥统计',icon:'∅',href:'/keystats.html'},
  {id:'simulation',label:'伪装',icon:'◈',href:'/simulation.html'},
  {id:'logs',label:'日志',icon:'☰',href:'/logs.html'},
  {id:'settings',label:'设置',icon:'⚙',href:'/settings.html'}
];

function renderSidebar(activeId){
  const logo=`<a class="sb-logo" href="/"><svg width="24" height="24" viewBox="0 0 28 28" fill="none"><rect x="1" y="1" width="26" height="26" rx="5" stroke="currentColor" stroke-width="1.5" fill="none" style="color:var(--acc)"/><path d="M8 14h4l2-4 2 8 2-4h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="color:var(--acc)"/><circle cx="8" cy="14" r="1.5" fill="currentColor" style="color:var(--acc)"/><circle cx="20" cy="14" r="1.5" fill="currentColor" style="color:var(--acc)"/></svg><span style="font-weight:600;font-size:13px">LLM Nexus</span></a>`;
  const nav=NAV.map(n=>`<a class="ni${n.id===activeId?' on':''}" href="${n.href}"><em class="ic">${n.icon}</em>${n.label}</a>`).join('');
  document.querySelector('.sidebar').innerHTML=logo+`<nav class="sb-nav">${nav}</nav><div class="sb-ft">v2.0 · LLM Nexus Proxy</div>`;
}

async function A(u,m='GET',b=null){const o={method:m,headers:{'Content-Type':'application/json'}};const cfg=JSON.parse(localStorage.getItem('proxy_auth')||'{}');if(cfg.apiKey)o.headers['Authorization']='Bearer '+cfg.apiKey;if(b)o.body=JSON.stringify(b);const r=await fetch(u,o);if(r.status===401){const t=prompt('API Key 验证失败，请输入正确的 API Key:');if(t){localStorage.setItem('proxy_auth',JSON.stringify({apiKey:t}));return A(u,m,b)}throw new Error('Auth failed')}return r.json()}

function toggleTheme(){const d=document.documentElement;const isLight=d.classList.contains('light');if(isLight){d.classList.remove('light');localStorage.setItem('proxy_theme','dark');document.getElementById('themeBtn').textContent='Light'}else{d.classList.add('light');localStorage.setItem('proxy_theme','light');document.getElementById('themeBtn').textContent='Dark'}}
function initTheme(){const t=localStorage.getItem('proxy_theme');if(t==='light'){document.documentElement.classList.add('light');const b=document.getElementById('themeBtn');if(b)b.textContent='Dark'}}
function toast(m){const t=document.createElement('div');t.style.cssText='position:fixed;bottom:16px;right:16px;background:var(--card);border:1px solid var(--bh);border-radius:6px;padding:8px 14px;font-size:12px;color:var(--p);z-index:9999;box-shadow:0 2px 8px rgba(0,0,0,.2)';t.textContent=m;document.body.appendChild(t);setTimeout(()=>t.remove(),1800)}
function fmt(n){return n>=1e6?(n/1e6).toFixed(1)+'M':n>=1e3?(n/1e3).toFixed(1)+'k':n}

function ensureAuth(){if(!localStorage.getItem('proxy_auth')){fetch('/admin/health').then(r=>{if(r.status===401)localStorage.setItem('proxy_auth',JSON.stringify({apiKey:'sk-proxy-default'}))}).catch(()=>{})}}
