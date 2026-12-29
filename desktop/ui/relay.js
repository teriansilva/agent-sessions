// The setup wizard's relay check: prove one real end-to-end encrypted session through the blind
// relay to the agent inside the Linux runtime, then read /healthz through it.
//
// The login stays in memory: it is never logged, stored or put into an error. Every path closes
// the socket, the session and the tunnel and clears its timers. Only one check runs at a time: a
// new call cancels the one in flight and waits for it to finish cleaning up.
import {relayUrls,runAppSession,solveAltchaAsync} from "../../web/src/homefree/connect";
import {createTunnel} from "../../web/src/homefree/tunnel";

/** The one relay this page may reach. Must match connect-src in desktop/setup/tauri.conf.json. */
export const RELAY_ORIGIN="https://relay.battlelab.superstatus.io";
export const STAGES=Object.freeze(["registering","connecting","paired","secured","verified"]);
export const CODES=Object.freeze(["relay_unreachable","challenge","agent_offline","busy","handshake","health","timeout","aborted"]);
const TEXT={
  relay_unreachable:"The relay could not be reached.",
  challenge:"The relay refused the check request, limited it, or sent a malformed challenge.",
  agent_offline:"The relay agent in the Linux runtime is not registered.",
  busy:"Another viewer is connected to this console.",
  handshake:"The encrypted handshake failed.",
  health:"The health check through the tunnel failed.",
  timeout:"The relay check timed out.",
  aborted:"The relay check was cancelled.",
};
export class RelayCheckError extends Error{
  constructor(code){super(TEXT[code]);this.name="RelayCheckError";this.code=code;}
}
// `enable` returns when the agent's service has started, not when it has registered, so the relay
// may answer "offline" for a moment (and "busy" while a previous check's slot is released). Those
// two answers are retried on this schedule. It stays under the relay's per-address viewer limit
// (burst 5, then one every 3 s).
export const RETRY_DELAYS=Object.freeze([1500,2500,4000,6000,8000]);
export const TIMEOUT_MS=45000;
const RETRYABLE=new Set(["agent_offline","busy"]);
// A relay error frame → this module's code. Anything unknown reads as the relay being unusable.
const RELAY_CODES={offline:"agent_offline",busy:"busy",captcha_failed:"challenge",rate_limited:"challenge",agent_unreachable:"agent_offline"};
const MAX_NUMBER=1000000;

let running=null;

function validLogin(login){
  const name=typeof login?.name==="string"?login.name.trim():"";
  // The password may be shown grouped ("abcd efgh …"). The key itself has no whitespace.
  const password=typeof login?.password==="string"?login.password.replace(/\s+/g,""):"";
  if(!/^[a-z0-9-]{1,64}$/.test(name)||!/^[a-z0-9]{32,128}$/.test(password))throw new RelayCheckError("handshake");
  return {name,password};
}
function validChallenge(c){
  return c&&c.algorithm==="SHA-256"&&typeof c.challenge==="string"&&typeof c.salt==="string"
    &&typeof c.signature==="string"&&Number.isSafeInteger(c.maxnumber)&&c.maxnumber>=0&&c.maxnumber<=MAX_NUMBER;
}

/**
 * @param {{name:string,password:string}} login
 * @param {(stage:string)=>void} [report] called once per stage, in STAGES order
 * @param {{signal?:AbortSignal,timeoutMs?:number}} [options]
 * @returns {Promise<void>} resolves once "verified" was reported; rejects with a RelayCheckError
 */
export async function checkRelay(login,report,options={}){
  const ctl=new AbortController();
  const previous=running;
  let finished;
  const mine=running={cancel:()=>ctl.abort(new RelayCheckError("aborted")),done:new Promise(r=>{finished=r})};
  // From here to `finished()` nothing may escape the try: the next call waits on `done`.
  let timer,stage=-1,answered="";
  const external=options.signal;
  const onExternal=()=>mine.cancel();
  const stageReached=name=>{
    const i=STAGES.indexOf(name);
    if(i<=stage||ctl.signal.aborted)return;
    stage=i;
    try{report?.(name)}catch{/* a display error must not end the check */}
  };
  try{
    if(previous){previous.cancel();await previous.done;}
    if(external?.aborted)mine.cancel();
    else external?.addEventListener("abort",onExternal,{once:true});
    const ms=Number.isFinite(options.timeoutMs)&&options.timeoutMs>0?options.timeoutMs:TIMEOUT_MS;
    timer=setTimeout(()=>ctl.abort(new RelayCheckError("timeout")),ms);
    if(ctl.signal.aborted)throw ctl.signal.reason;
    const {name,password}=validLogin(login);
    stageReached("registering");
    for(let attempt=0;;attempt++){
      try{
        await once(name,password,ctl.signal,stageReached);
        return;
      }catch(err){
        if(ctl.signal.aborted)throw ctl.signal.reason;
        if(!(err instanceof RelayCheckError))throw new RelayCheckError("relay_unreachable");
        if(!RETRYABLE.has(err.code)||attempt>=RETRY_DELAYS.length)throw err;
        answered=err.code;
        await sleep(RETRY_DELAYS[attempt],ctl.signal);
      }
    }
  }catch(err){
    const code=err instanceof RelayCheckError?err.code:"relay_unreachable";
    // Out of time while the relay kept answering "offline": say that, it is the cause.
    throw new RelayCheckError(code==="timeout"&&answered?answered:code);
  }finally{
    clearTimeout(timer);
    external?.removeEventListener("abort",onExternal);
    if(running===mine)running=null;
    finished();
  }
}

function sleep(ms,signal){
  return new Promise((resolve,reject)=>{
    const stop=()=>{clearTimeout(t);reject(signal.reason)};
    const t=setTimeout(()=>{signal.removeEventListener("abort",stop);resolve()},ms);
    signal.addEventListener("abort",stop,{once:true});
  });
}

// One attempt: challenge → socket → pairing → handshake → /healthz. Owns and closes everything it opens.
async function once(name,password,signal,stageReached){
  const {altchaUrl,wsUrl}=relayUrls(RELAY_ORIGIN,name);
  let ws,session,tunnel,phase="challenge",ended=false,fail;
  // Rejects when the check is cancelled or the session ends, so no await below can hang on a
  // socket that is already gone.
  const stopped=new Promise((_,reject)=>{fail=reject});
  stopped.catch(()=>{});
  const guard=p=>{Promise.resolve(p).catch(()=>{});return Promise.race([p,stopped])};
  const release=()=>{
    try{tunnel?.close()}catch{/* already closed */}
    try{session?.close()}catch{/* already closed */}
    try{ws?.close()}catch{/* already closed */}
  };
  const onAbort=()=>{fail(signal.reason);release()};
  signal.addEventListener("abort",onAbort,{once:true});
  try{
    if(signal.aborted)throw signal.reason;
    let resp;
    try{
      resp=await fetch(altchaUrl,{signal,credentials:"omit",redirect:"error",cache:"no-store"});
    }catch{throw new RelayCheckError("relay_unreachable")}
    if(!resp.ok)throw new RelayCheckError("challenge");
    let challenge,captcha;
    try{challenge=await guard(resp.json())}catch{if(signal.aborted)throw signal.reason;throw new RelayCheckError("challenge")}
    if(!validChallenge(challenge))throw new RelayCheckError("challenge");
    // Sliced, so the page keeps painting and a cancel or the deadline lands during the search.
    try{captcha=await solveAltchaAsync(challenge,signal)}catch{throw new RelayCheckError("challenge")}
    phase="socket";
    try{ws=new WebSocket(wsUrl)}catch{throw new RelayCheckError("relay_unreachable")}
    stageReached("connecting");
    session=await guard(runAppSession(ws,password,captcha,{
      onFrame:f=>tunnel?.feed(f),
      onEvent:e=>{
        if(e.type==="paired"){phase="paired";stageReached("paired")}
        else if(e.type==="secured"){phase="secured";stageReached("secured")}
        else if(e.type==="closed"||e.type==="expired"){ended=true;fail(new Error("closed"));try{tunnel?.close()}catch{/* already closed */}}
      },
    }));
    tunnel=createTunnel(session.sendFrame);
    if(ended)throw new Error("closed");
    const check=await guard(tunnel.fetch("/healthz",{signal}));
    let body=null;
    try{body=await guard(check.json())}catch{/* judged below */}
    if(check.status!==200||body?.ok!==true)throw new RelayCheckError("health");
    stageReached("verified");
  }catch(err){
    if(signal.aborted)throw signal.reason;
    if(err instanceof RelayCheckError)throw err;
    // A relay error frame arrives as connect.ts's ViewerError with the relay's own code.
    const relayCode=phase==="socket"&&typeof err?.code==="string"?err.code:"";
    if(RELAY_CODES[relayCode])throw new RelayCheckError(RELAY_CODES[relayCode]);
    throw new RelayCheckError(phase==="paired"?"handshake":phase==="secured"?"health":"relay_unreachable");
  }finally{
    signal.removeEventListener("abort",onAbort);
    release();
  }
}
