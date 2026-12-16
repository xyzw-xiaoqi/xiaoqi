// 游戏窗口预加载：在游戏脚本前安装登录注入（读本分区 localStorage 的 xq_login_info）
(function(){
  let info=null;
  try{ info=JSON.parse(localStorage.getItem('xq_login_info')||'null'); }catch(_){}
  if(!info) return;
  let done=false;
  function hook(LoginService){
    if(done||!LoginService) return;
    try{
      if(typeof LoginService.mix==='function'){
        const p={}; if(info.platformExt!==undefined)p.platformExt=info.platformExt;
        if(info.info!==undefined)p.info=info.info;
        if(info.serverId!==undefined)p.serverId=info.serverId;
        LoginService.mix(p);
      }
      if(typeof LoginService.authUser==='function'&&!LoginService.authUser.__xq){
        const orig=LoginService.authUser;
        const hooked=function(req){ req=req||{};
          if(info.platformExt!==undefined)req.platformExt=info.platformExt;
          if(info.info!==undefined)req.info=info.info;
          if(info.serverId!==undefined)req.serverId=info.serverId;
          return orig.call(LoginService,req); };
        hooked.__xq=true; hooked.origAuth=orig; hooked.serverList=orig.serverList;
        LoginService.authUser=hooked;
      }
      if(typeof LoginService.serverList==='function'&&info.Isolate!==undefined&&!LoginService.serverList.__xq){
        const origSL=LoginService.serverList;
        const hookedSL=function(req){ req=req||{}; req.Isolate=info.Isolate; return origSL.call(LoginService,req); };
        hookedSL.__xq=true; LoginService.serverList=hookedSL;
      }
      done=true;
    }catch(_){}
  }
  const timer=setInterval(()=>{
    try{
      if(typeof window.__require==='function'&&!window.__require.__xq){
        const origReq=window.__require;
        const wrapped=function(){ const r=origReq.apply(this,arguments);
          if(r&&r.LoginService)Promise.resolve().then(()=>hook(r.LoginService));
          return r; };
        wrapped.__xq=true; window.__require=wrapped;
      }
      if(typeof window.__require==='function'){
        const di=window.__require('data-index');
        if(di&&di.LoginService)hook(di.LoginService);
      }
    }catch(_){}
    if(done)clearInterval(timer);
  },200);
  setTimeout(()=>clearInterval(timer),120000);
})();
