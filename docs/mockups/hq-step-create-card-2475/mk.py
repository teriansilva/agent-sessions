"""Writes board.html: five states of one synthetic step list (no personal content)."""
import pathlib
STEPS=["Create the project “Rentals”","Start a session that sets up the repository","Write the playbook “Rentals”","Deploy the playbook to the project"]
DET=["Project created. · 2 min ago","An API session creates the repository and checks it out in the project folder.","",""]
G='ab-ghost nj-plate'; P='ab-primary nj-plate'
PLUS='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="3" width="18" height="18" stroke-dasharray="4 3"/><path d="M12 8v8M8 12h8"/></svg>'
def lst(state, slot):
    rows=''
    for i,(t,d) in enumerate(zip(STEPS,DET)):
        st='done' if i==0 else ('next' if i>1 else ('held' if state=='held' else 'now'))
        w={'done':'Done','held':'Held','now':'No card' if state in('empty','error') else 'Checking' if state=='unsure' else 'Now','next':'Next' if i==2 else 'Later'}[st]
        if st=='held': d='The folder of this project is gone. Nothing was started.'
        cls=' nocard' if st=='now' and state in('empty','error','unsure') else ''
        rows+=f'<li class="s-row s-row_{st}{cls}"><span class="s-n">{i+1:02d}</span><span class="s-mk"></span><span class="s-body"><span class="s-t">{t}</span>'+(f'<span class="s-d">{d}</span>' if d else '')+f'</span><span class="s-w">{w}</span>'
        if st=='next': rows+=f'<button class="{G} s-disc">Discuss this step</button>'
        rows+='</li>'
        if i==1 and slot: rows+=f'<li class="s-slot">{slot}</li>'
    pips=''.join(f'<i class="s-pip_{"done" if i==0 else ("held" if state=="held" else "now") if i==1 else "next"}"></i>' for i in range(4))
    foot='Step 2 is on hold. Tell me how to change it, skip it, or end the steps.' if state=='held' else 'Only the card in front of you can run. Tell me to change, reorder, skip or add a step.'
    prog='Held at step 2' if state=='held' else 'Step 2 of 4'
    return f'<section class="c-card nj-frame-sm s-list"><div class="c-head"><span class="c-k">Steps</span><span class="s-title">Set up Rentals</span><span class="s-prog">{prog}<span class="s-pips">{pips}</span></span></div><ol class="s-rows">{rows}</ol><div class="s-foot"><p>{foot}</p><button class="{G}">End steps</button></div></section>'
def ans(text, extra='', proc=''):
    return f'<article class="mi-event ac-answer nj-frame-sm"><div class="mi-eventHead ac-label ac-speaker"><img class="ac-speakerPoster" src="../../../web/public/hq/us-woman.jpg" alt="">General Jessica Hale</div>{proc}'+(f'<div class="mi-eventText ac-text">{text}</div>' if text else '')+extra+'</article>'
def cont(b,t): return f'<div class="ac-continuation"><span>↳</span><b>{b}</b><span>· {t}</span></div>'
def empty(err=''):
    return f'<div class="empty"><p class="lead">No card was created for this step.</p><p class="say">HQ writes the card and shows it here. Nothing starts until you decide on it.</p><div class="acts"><button class="{G} create">{PLUS}Create the card</button><button class="{G}">Discuss this step</button></div>{err}</div>'
UNSURE=f'<div class="empty"><p class="lead" role="status">No answer came back.</p><p class="say">HQ may or may not have been asked. BattleLab keeps checking. Trying again sends the same request, so HQ is not asked twice.</p><div class="acts"><button class="{G} create">{PLUS}Try again</button><button class="{G}">Discuss this step</button></div></div>'
CARD=f'''<div class="c-card nj-frame-sm" style="margin-top:0"><div class="c-head"><span class="c-k">Proposal</span>Session<span class="c-st">Waiting for you</span></div><div class="c-body"><dl class="c-kv"><dt>Project</dt><dd>Rentals</dd><dt>Agent</dt><dd>Claude Code</dd><dt>Session</dt><dd>API session</dd></dl><div class="c-blockLabel">Brief, verbatim</div><div class="c-verbatim">Create the repository “rentals” and check it out in this folder. Report the URL.</div></div><div class="c-actions"><button class="{P}">Start session</button><button class="{G}">Dismiss</button></div></div>'''
NO='I did not create a card for step 2, "Start a session that sets up the repository", so there is nothing to confirm yet. Ask me to create the card for step 2, tell me to change or skip it, or end the steps.'
RF='I did not create a card for step 2, "Start a session that sets up the repository", so there is nothing to confirm yet. My last attempt was refused: "the agent index is out of date; call list_agents again". Ask me to create the card for step 2, tell me to change or skip it, or end the steps.'
WORK='<div class="creating"><div class="nj-acquire"></div><p class="lead" role="status">HQ is writing the card.</p><p class="say">Nothing starts. Stop is in the message box.</p></div>'
PROC='<div class="ac-proc ac-procLive"><div class="ac-procSummary"><div class="nj-acquire ac-procBar"></div><span class="ac-procNow">Reading your agents</span><span class="ac-procTally">2 steps · 6 s</span></div></div>'
B=[('1 · NO CARD: HQ SAYS SO, THE STEP OFFERS IT',cont('After your confirm','HQ continues')+ans(NO)+lst('empty',empty()),'The answer is the server’s fixed text (PR #2476), never the model’s. The list moves under the turn that reported it, so the control sits next to the words. The square is hollow and the state is a word.'),
('2 · ASKED: HQ IS WRITING IT',cont('You asked for step 2’s card','HQ creates it')+ans('',proc=PROC)+lst('work',WORK),'Both controls leave while the turn runs, in every tab: the state is the running turn’s, so a reload shows the same. The bar holds still outside Full motion.'),
('3 · THE CARD ARRIVED',cont('You asked for step 2’s card','HQ creates it')+ans('Step 2’s card is below. Check the brief, then start it.')+lst('card',CARD),'Today’s session card, unchanged. Its filled button is the only one that starts anything.'),
('4 · REFUSED AGAIN, AND A REQUEST THE SERVER REFUSED',cont('You asked for step 2’s card','HQ creates it')+ans(RF)+lst('error',empty('<p class="err" role="alert">HQ was not asked: a question is already running in this conversation. Nothing repeats by itself.</p>')),'A staging refusal is in HQ’s answer. The red line is the request itself, refused by the server before anything was written (a turn already running, steps changed, conversation full). Only the server’s own word says “not asked”.'),
('5 · NO ANSWER CAME BACK',cont('After your confirm','HQ continues')+ans(NO)+lst('unsure',UNSURE),'A lost answer is never called a refusal: the request may have arrived. The page reads the conversation until the server shows the turn; Try again keeps the same turn id.'),
('6 · FOR COMPARISON: A HELD STEP',cont('After your confirm','HQ continues')+ans('Step 2 did not run: the project’s folder is gone. Should I change the step, skip it, or end the steps?')+lst('held',''),'Held means a card existed and did not complete: filled square, the reason, and HQ’s question. No “Create the card”.')]
panels=''.join(f'<div class="cell"><div class="lab">{a}</div><div class="panel">{b}</div><p class="ann">{n}</p></div>' for a,b,n in B)
css='''body{margin:0;padding:24px;height:auto;overflow:visible;background:var(--bg-0);color:var(--text-1);font:14px/1.5 "Inter","DejaVu Sans",sans-serif}
:root{--font-mono:"Liberation Mono",monospace}
button{font-family:var(--font-display)}
h1{font:700 18px var(--font-mono);margin:0 0 4px}.sub{margin:0 0 20px;color:var(--text-2);font-size:13px;max-width:1100px}
.board{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:28px;align-items:start}body.mobile .board{grid-template-columns:1fr}body.mobile{padding:12px}
.lab{margin:0 0 8px;color:var(--text-2);font:11px var(--font-mono);letter-spacing:.06em}.panel{border:1px solid var(--border);background:var(--bg-1);padding:12px}.ann{margin:8px 0 0;color:var(--text-2);font-size:12px}
/* ---- proposed, for StepList.module.css (tokens only) ---- */
.s-row_now.nocard .s-mk{background:transparent;border-color:var(--warn-text)}
.s-row_now.nocard .s-w{color:var(--warn-text)}
.empty,.creating{border:1px dashed var(--hud-dim);padding:var(--sp-3)}
.creating{padding-top:0}.creating .nj-acquire{margin:0 calc(-1*var(--sp-3)) var(--sp-3)}
.lead{margin:0;font-size:var(--fs-row);font-weight:600;line-height:1.45}
.say{margin:2px 0 0;font-size:var(--fs-row);line-height:1.45;color:var(--text-2)}
.acts{display:flex;flex-wrap:wrap;gap:var(--sp-2);margin-top:var(--sp-3)}
.create.create{--nj-edge:var(--hud);color:var(--text-1)}
@media(max-width:800px){.acts button{flex:1 1 100%}}
.err{margin:var(--sp-2) 0 0;font-size:var(--fs-row);line-height:1.45;color:var(--danger-text)}
'''
html=f'''<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>#2475 · a step without a card</title><link rel="stylesheet" href="../../../web/src/index.css"><link rel="stylesheet" href="modules.css"><style>{css}</style></head><body><script src="head.js"></script><h1>#2475 Phase 2 · a step without a card</h1><p class="sub">Synthetic steps, no personal content. “Create the card” is an outlined control in a dashed, empty place: it asks HQ for a card and starts nothing. The filled button appears only on the card itself.</p><div class="board">{panels}</div></body></html>'''
pathlib.Path(__file__).with_name('board.html').write_text(html)
