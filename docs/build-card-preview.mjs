import { readFileSync,writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { mock } from "node:test";
import { INTAKE_TOPICS } from "../src/agent/intake.ts";
import { leaveHint, trackProgress } from "../src/im/progress.ts";

// Generate static examples from the same state changes as the bot. No platform or market requests.
const example = {};
const tools = { quote:"market_quotes", drawdown:"news", timing:"market_history", hold:"events_risk",
	valuation:"fundamentals", income:"fundamentals", catalyst:"events_risk", etf:"etf" };
mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_790_000_000_000 });
async function tick(ms) {
	mock.timers.tick(ms);
	await new Promise(resolve => setImmediate(resolve));
}
for (const key of Object.keys(INTAKE_TOPICS)) {
	const frames = example[key] = [];
	const job = trackProgress("dingtalk", async stage => { frames.push(stage); }, true, key);
	await tick(1000);
	job.observe({ event:"dequeued" });
	job.observe({ event:"tool_start", tool:"tunmeng_market_search" });
	await tick(5000);
	const tool = "tunmeng_" + tools[key];
	job.observe({ event:"tool_start", tool });
	await tick(5000);
	job.observe({ event:"market_read", tool, usable:true, durationMs:600 });
	await tick(5000);
	if (key === "catalyst") {
		for (const name of ["news", "fundamentals", "market_quotes"])
			job.observe({ event:"market_read", tool:"tunmeng_" + name, usable:true, durationMs:500 });
		job.observe({ event:"model_turn" });
		await tick(5000);
		await tick(30000);
		await tick(30000);
	}
	job.observe({ event:"tool_start", tool:"tunmeng_submit" });
	await tick(5000);
	await job.finish("sent", true);
}
mock.timers.reset();

const model = ["src/agent/intake.ts","src/im/intake-cards.ts"].map(file=>stripTypeScriptTypes(readFileSync(file,"utf8")).replace(/^import .*$/gm,"").replaceAll("export ","").replace(/[ \t]+$/gm,"").replace(/\n{3,}/g,"\n\n")).join("\n");
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shi · 股民咨询卡片体验</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f2f5f9;color:#162237;font:15px/1.5 system-ui,"Microsoft YaHei",sans-serif}
main{width:min(244px,calc(100% - 24px));margin:clamp(20px,7vh,80px) auto}
nav,footer{display:flex;align-items:center;justify-content:space-between;margin:14px 2px;color:#52637b;font-size:12px}
nav strong{display:flex;align-items:center;gap:10px;font-size:16px;color:#162237}svg{background:#175ccc;color:white;border-radius:10px;padding:7px}
article{background:#fff;border-radius:16px;box-shadow:0 3px 15px #193a6410;overflow:hidden}
header{font-weight:650;font-size:15px;padding:10px 12px;background:#e1edff;color:#124ea6;overflow-wrap:anywhere}
section{padding:9px 12px 12px}p{white-space:pre-line;overflow-wrap:anywhere;margin:0;color:#57677c;line-height:1.5;font-size:15px}
h3,label{display:block;font-size:15px;font-weight:600;margin:10px 0 6px}
.grid{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}
button,input{font:inherit;border:none;border-radius:22px;padding:7px 22px;min-height:36px;color:inherit;background:#f0f3f7;cursor:pointer}
button{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:550;transition:background .15s,transform .15s}button:hover{filter:brightness(.96)}button:active{transform:scale(.97)}:focus-visible{outline:2px solid #236ddd}
.top button,.again{background:#eaf2ff;color:#155bc3}.primary{background:#155fd8;color:white}
input{border-radius:15px;display:block;padding:11px;width:100%;background:white;border:1px solid #ced7e4;margin:8px 0;cursor:text}input::placeholder{color:#718197;font-size:13px}
.actions{display:grid;grid-template-columns:2fr 3fr;gap:8px;margin-top:16px}.again{margin-top:14px;width:100%}
footer button{padding:0 3px;color:#165fc7;background:none;font-size:13px}#error{color:#b62c1b}
aside{margin:16px 2px 0;font-size:12px;color:#51627b}
aside label{font-size:13px;font-weight:400;display:flex;align-items:center;gap:6px;cursor:pointer}
aside input{display:inline-block;width:15px;height:15px;margin:0;min-height:0;padding:0;accent-color:#175ccc}
aside button{background:white;color:#175ccc;border:1px solid #d6e1f1;border-radius:12px;padding:5px 12px;min-height:32px}
aside div{display:flex;align-items:center;justify-content:space-between;gap:8px}
aside small{font-size:12px;display:block;margin:0 0 8px}
footer{margin-top:8px}
</style>
<main><nav><strong><svg width="36" height="36" viewBox="0 0 24 24"><path d="M2 18L9 9L14 14L22 4 M14 4H22V12" stroke="currentColor" stroke-width="2.3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>Shi 股票咨询</strong>离线演示</nav>
<article aria-live="polite"><header></header><section></section></article>
<aside></aside>\n<footer>模拟进度 · 不会发送消息<button id="reset">重新开始</button></footer></main>
<script type="module">
const randomUUID=()=>"local";
const leaveHint=${JSON.stringify(leaveHint)};
${model}
const section=document.querySelector("section");
let cards,id,view,subject="",question="";
const aside=document.querySelector("aside");
const examples=${JSON.stringify(example)};
let timer,frames=[],pos=0,paused=false,queued=false;
function start(){clearTimeout(timer);paused=false;queued=false;cards=createIntakeCards();({id,view}=cards.open({chatType:"direct"}));subject=question="";render()}
function act(move,fields={}){
 const next=cards.act(id,()=>true,{move,revision:view.revision,...fields});view=next.view;
 if(view.error){document.getElementById("error").textContent=view.error;return}
 clearTimeout(timer);
 if(next.intake){
  frames=examples[next.intake.topic].slice(queued?0:1);
  pos=0;paused=false;
 }
 render()
}
function advance(){
 clearTimeout(timer);
 if(view.step!=="submitted"||pos>=frames.length)return;
 view={...view,progress:frames[pos++]};render()
}
function controls(){
 aside.replaceChildren();
 if(view.step!=="submitted"){
  const label=el("label",aside),check=el("input",label);
  check.type="checkbox";check.checked=queued;check.onchange=()=>{queued=check.checked};
  label.append("模拟前一个问题还在处理");return;
 }
 if(pos===frames.length){
  el("small",aside,"演示结束。实际答复会发在同一聊天中。");
  btn(aside,"再看一次",()=>{pos=0;paused=false;delete view.progress;render()});return;
 }
 el("small",aside,"加速演示 · 时间和查询结果均为模拟");
 const bar=el("div",aside);
 btn(bar,paused?"继续":"暂停",()=>{clearTimeout(timer);paused=!paused;controls()});
 btn(bar,"下一步",()=>{paused=true;advance()});
 if(!paused)timer=setTimeout(advance,2000);
}
function el(tag,parent,text,cl){let e=document.createElement(tag);if(text)e.textContent=text;if(cl)e.className=cl;parent.append(e);return e}
function btn(p,t,fn,cl){const b=el("button",p,t,cl);b.type="button";b.onclick=fn;return b}
function render(){
 controls();
 const {title,hint}=cardCopy(view);document.querySelector("header").textContent=title;section.replaceChildren();el("p",section,hint);
 if(view.step==="menu")MENU_GROUPS.forEach(({title,topics},i)=>{
 el("h3",section,title);let g=el("div",section,"",i?"grid":"grid top");
 for(const topic of topics)btn(g,INTAKE_TOPICS[topic].button,()=>act("choose",{topic}))
 });
 if(view.step==="form"){
 const t=INTAKE_TOPICS[view.topic],f=el("form",section);el("label",f,"股票 / ETF 名称或代码").htmlFor="s";
 const s=el("input",f);s.id="s";s.maxLength=SUBJECT_LIMIT;s.value=subject;s.placeholder=t.example;
 el("p",f).id="error";const q=el("input",f);q.maxLength=QUESTION_LIMIT;q.value=question;q.placeholder="选填 · "+t.focus;q.setAttribute("aria-label","补充问题");
 const g=el("div",f,"","actions");btn(g,"返回",()=>{subject=s.value;question=q.value;act("back")});el("button",g,t.submit,"primary");
 f.onsubmit=e=>{e.preventDefault();act("submit",{subject:s.value,question:q.value})};s.focus()
 }
 if(view.step==="submitted"&&view.reuse)btn(section,"再问这只",()=>act("again"),"again")
}
document.querySelector("#reset").onclick=start;start()
</script></html>`;
writeFileSync("docs/shi-card-preview.html",html);
