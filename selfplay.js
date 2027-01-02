const { spawn } = require('child_process');
const net = require('net');
const path = require('path');
const fs = require('fs');
const { WebSocket } = require('ws');
const { chooseTurnPlan, chooseCreate, chooseMove, choosePendingAction } = require('./ai');

const ANIMALS = {
  mole: { level: 1 }, weasel: { level: 2 }, python: { level: 3 },
  rabbit: { level: 1 }, fox: { level: 2 }, eagle: { level: 3 },
  krill: { level: 1 }, seal: { level: 2 }, orca: { level: 3 },
  grasshopper: { level: 1 }, treefrog: { level: 2 }, crocodile: { level: 3 },
  chameleon: { level: 0 },
};
const ANIMAL_CHAINS = {mole:'A',weasel:'A',python:'A',rabbit:'B',fox:'B',eagle:'B',krill:'C',seal:'C',orca:'C',grasshopper:'D',treefrog:'D',crocodile:'D'};
const CHAINS = [[0,1,2],[0,1,3],[0,2,3],[1,2,3]];
const COLORS = ['#eb785d','#4c9b8a','#6384d8','#d69a3d'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const serialize = value => JSON.stringify(value);

function adjacent(cell) {
  const x=cell%3,y=Math.floor(cell/3),out=[];
  if(x>0)out.push(cell-1);if(x<2)out.push(cell+1);if(y>0)out.push(cell-3);if(y<2)out.push(cell+3);
  return out;
}

function reservePort() {
  return new Promise((resolve,reject)=>{
    const socket=net.createServer();
    socket.once('error',reject);
    socket.listen(0,'127.0.0.1',()=>{const {port}=socket.address();socket.close(error=>error?reject(error):resolve(port));});
  });
}

class SelfPlayBot {
  constructor(url,name,onState) {
    this.url=url;this.name=name;this.onState=onState;this.id=null;this.state=null;
    this.plan=null;this.turnId=null;this.lastActionKey=null;
    this.busy=false;this.waiters=[];this.ws=null;
  }
  async connect() {
    this.ws=new WebSocket(this.url);
    this.ws.on('message',raw=>{
      const message=JSON.parse(String(raw));
      if(message.type==='joined')this.id=message.id;
      if(message.type==='state'){
        this.state=message.state;
        this.onState?.(message.state);
      }
      for(let i=this.waiters.length-1;i>=0;i--){
        if(this.waiters[i].predicate(message)){const [waiter]=this.waiters.splice(i,1);clearTimeout(waiter.timer);waiter.resolve(message);}
      }
      this.scheduleAction();
    });
    this.ws.on('error',error=>{for(const waiter of this.waiters.splice(0)){clearTimeout(waiter.timer);waiter.reject(error);}});
    await new Promise((resolve,reject)=>{this.ws.once('open',resolve);this.ws.once('error',reject);});
  }
  send(message){if(this.ws?.readyState===WebSocket.OPEN)this.ws.send(JSON.stringify(message));}
  waitFor(predicate,timeout=15000){
    return new Promise((resolve,reject)=>{
      const waiter={predicate,resolve,reject,timer:setTimeout(()=>{this.waiters=this.waiters.filter(item=>item!==waiter);reject(new Error(`${this.name}等待伺服器回覆逾時`));},timeout)};
      this.waiters.push(waiter);
    });
  }
  boardForAI(state){
    return state.board.map(stack=>stack.map((piece,index)=>{
      if(index>=stack.length-2)return {...piece};
      return {...piece,animal:'unknown',level:0,owner:'unknown',unknown:true};
    }));
  }
  actionKey(state){
    const player=state.players[state.turn];
    const self=state.players.find(item=>item.id===this.id);
    return serialize([player?.id,state.active,state.pendingEffect,state.board.map(stack=>stack.map(piece=>piece.uid)),self?.hand]);
  }
  scheduleAction(){
    const state=this.state;
    if(!state?.started||state.winner||!this.id||this.busy)return;
    const current=state.players[state.turn],pending=state.pendingEffect;
    if(pending?.playerId!==this.id&&current?.id!==this.id)return;
    const key=this.actionKey(state);if(key===this.lastActionKey)return;
    this.busy=true;this.lastActionKey=key;
    setImmediate(()=>{try{this.act(state);}catch(error){console.error(`[${this.name}]`,error.stack||error);}finally{this.busy=false;if(this.state!==state)this.scheduleAction();}});
  }
  act(state){
    const self=state.players.find(item=>item.id===this.id);if(!self)return;
    const board=this.boardForAI(state),hand=self.hand||[],pending=state.pendingEffect,activeChains=state.selectedChains||[];
    if(pending?.playerId===this.id){
      if(pending.type==='connection-move'){
        const preferred=chooseMove(board,this.id,hand,activeChains);
        let move=preferred&&pending.targets.includes(preferred.from)&&adjacent(preferred.from).includes(preferred.to)?preferred:null;
        if(!move){const from=pending.targets.find(cell=>state.board[cell]?.length);if(Number.isInteger(from))move={from,to:adjacent(from)[0]};}
        if(move)this.send({type:'connectionMove',from:move.from,to:move.to});
        else this.send({type:'connection-move-skip'});
        return;
      }
      if(pending.type==='ghost-move'){
        const preferred=chooseMove(board,this.id,hand,activeChains);
        const valid=move=>move&&pending.targets.includes(move.from)&&(pending.animal==='chameleon'||board[move.from]?.at(-1)?.animal===pending.animal)&&adjacent(move.from).includes(move.to);
        let move=valid(preferred)?preferred:null;
        if(!move){const from=pending.targets.find(cell=>state.board[cell].length&&(pending.animal==='chameleon'||state.board[cell].at(-1).animal===pending.animal));if(Number.isInteger(from))move={from,to:adjacent(from)[0]};}
        if(move)this.send({type:'ghostMove',from:move.from,to:move.to});
        return;
      }
      let action=choosePendingAction(board,hand,pending,this.id,activeChains);
      if(pending.type==='grasshopper-swap'&&(!action||action.type!=='grasshopperSwap'||!Number.isInteger(action.handIndex)||action.handIndex<0||action.handIndex>=hand.length))action=hand.length?{type:'grasshopperSwap',handIndex:0}:null;
      if(!action){
        if(pending.type==='fox-return')action={type:'foxReturn',animals:hand.slice(0,pending.count)};
        else if(pending.type==='seal-select')action={type:'sealChoose',handIndex:0};
        else if(pending.type==='combo-return')action={type:'comboReturn',handIndex:0};
        else if(pending.targets?.length)action={type:'effectMove',to:pending.targets[0]};
      }
      if(action)this.send(action);
      return;
    }
    if(state.players[state.turn]?.id!==this.id||self.ghost)return;
    if(this.turnId!==this.id||!state.active){this.turnId=this.id;this.plan=null;}
    const active=state.active||{created:false,moved:false};
    if(!active.created){
      if(active.moved){
        const create=this.plan?.create&&hand.includes(this.plan.create.animal)&&this.canCreate(board,this.plan.create.animal,this.plan.create.cell)?this.plan.create:chooseCreate(board,hand,this.id,activeChains);
        if(create)this.send({type:'create',animal:create.animal,cell:create.cell});else this.send({type:'skip'});
        return;
      }
      this.plan=chooseTurnPlan(board,hand,this.id,activeChains);
      if(!this.plan){
        const create=chooseCreate(board,hand,this.id,activeChains);
        if(create)this.plan={create,move:null,order:'create-first'};
        else{
          const move=chooseMove(board,this.id,hand,activeChains);
          if(move)this.plan={create:null,move,order:'move-first'};
        }
      }
      if(!this.plan){this.send({type:'skip'});return;}
      if(this.plan.order==='move-first'&&this.plan.move){this.send({type:'move',from:this.plan.move.from,to:this.plan.move.to});return;}
      const create=this.plan.create;
      if(create&&hand.includes(create.animal)&&this.canCreate(board,create.animal,create.cell))this.send({type:'create',animal:create.animal,cell:create.cell});
      else this.send({type:'skip'});
      return;
    }
    if(!active.moved){
      const planned=this.plan?.move;
      let move=planned&&state.board[planned.from]?.at(-1)?.animal===planned.animal&&adjacent(planned.from).includes(planned.to)?planned:chooseMove(board,this.id,hand,activeChains);
      if(!move){for(let from=0;from<board.length;from++)if(board[from].length){move={from,to:adjacent(from)[0],animal:board[from].at(-1).animal};break;}}
      if(move)this.send({type:'move',from:move.from,to:move.to});else this.send({type:'skip'});
    }
  }
  canCreate(board,animal,cell){
    const level=ANIMALS[animal]?.level,stack=board[cell];if(level===undefined||!stack)return false;
    if(level===1)return stack.length===0;
    if(!stack.length)return animal==='chameleon';
    const top=stack.at(-1),topLevel=ANIMALS[top.animal]?.level??top.level??0;
    if(top.animal==='chameleon')return true;
    if(animal==='chameleon')return topLevel<3;
    return topLevel===level-1;
  }
  close(){try{this.ws?.close();}catch{}}
}

async function runGame(url,index,chains,turnLimit){
  const summary={gameIndex:index+1,chains:chains.slice(),turns:0,connections:0,connectionsByChain:{},connectionBursts:{2:0,3:0,4:0},bagExhaustions:0,eliminations:0,revivals:0,eagleCreations:0,eaglePlayTurns:0,eagleTurnsWithConnection:0,eagleConnectionsOnPlayTurns:0,eagleHeldTurnSamples:[],stalled:false,winner:null,winnerSeat:null,winnerHand:null,lastStates:[]};
  let previousTurn=null,previousLog=[],currentTurnActor=null,currentTurnPlayedEagle=false,currentTurnConnections=0;
  const finishEagleTurn=()=>{
    if(currentTurnPlayedEagle){summary.eaglePlayTurns++;if(currentTurnConnections>0)summary.eagleTurnsWithConnection++;summary.eagleConnectionsOnPlayTurns+=currentTurnConnections;}
    currentTurnPlayedEagle=false;currentTurnConnections=0;
  };
  const handTrackers=Array.from({length:4},()=>({started:false,ownTurns:0,lastTurnSeat:null,eagleLots:[],previousLog:[]}));
  let finished=false;
  const observe=state=>{
    const turnId=state.players[state.turn]?.id;
    summary.lastTurnId=turnId;
    if(state.started&&turnId!==previousTurn){summary.turns++;previousTurn=turnId;}
    const entries=state.log||[];
    const signature=entry=>serialize([entry.text,entry.type,entry.action,entry.snapshot]);
    let overlap=Math.min(previousLog.length,entries.length);
    while(overlap>0&&previousLog.slice(-overlap).map(signature).join('\n')!==entries.slice(0,overlap).map(signature).join('\n'))overlap--;
    for(const entry of entries.slice(overlap)){
      const turnStart=entry.text.match(/(?:^|。)([^。]+?)開始(?:遊魂)?回合/);
      if(turnStart){finishEagleTurn();currentTurnActor=turnStart[1];}
      if(entry.text.includes('安排老鷹轉生')){summary.eagleCreations++;if(currentTurnActor&&entry.text.startsWith(currentTurnActor))currentTurnPlayedEagle=true;}
      if(entry.type==='connection'&&entry.action?.kind==='connection'){
        summary.connections++;
        if(currentTurnPlayedEagle)currentTurnConnections++;
        const line=entry.text.match(/食物鏈 ([A-D])完成平衡/);
        const kind=line?line[1]:(entry.text.includes('變色龍')?'變色龍':'未知');
        summary.connectionsByChain[kind]=(summary.connectionsByChain[kind]||0)+1;
      }
      const burst=entry.text.match(/本回合共移除\s+(\d+)\s+條連線/);if(burst&&summary.connectionBursts[burst[1]]!==undefined)summary.connectionBursts[burst[1]]++;
      if(entry.text.includes('靈魂庫已歸零且本次抽取尚未完成'))summary.bagExhaustions++;
      if(entry.text.includes('失去成為正職員工的資格'))summary.eliminations++;
      if(entry.text.includes('恢復實習生身分'))summary.revivals++;
    }
    previousLog=entries.slice();
    if(state.winner){summary.winner=state.winner;summary.winnerSeat=state.players.find(player=>player.name===state.winner)?.seat??null;}
  };
  const bots=Array.from({length:4},(_,seat)=>new SelfPlayBot(url,`自動測試 ${index+1}-${seat+1}`,state=>{
    if(finished)return;
    if(seat===0)observe(state);
    const self=state.players.find(item=>item.seat===seat);
    const tracker=handTrackers[seat],currentTurnSeat=state.players[state.turn]?.seat??null;
    const entries=state.log||[],signature=entry=>serialize([entry.text,entry.type,entry.action,entry.snapshot]);
    let logOverlap=Math.min(tracker.previousLog.length,entries.length);
    while(logOverlap>0&&tracker.previousLog.slice(-logOverlap).map(signature).join('\n')!==entries.slice(0,logOverlap).map(signature).join('\n'))logOverlap--;
    const newEntries=entries.slice(logOverlap);tracker.previousLog=entries.slice();
    const seatOf=id=>state.players.find(item=>item.id===id)?.seat??null;
    summary.lastStates[seat]={
      seat:seat+1,currentPlayer:state.players[state.turn]?.name||null,currentSeat:(state.players[state.turn]?.seat??-1)+1,
      active:state.active,pendingEffect:state.pendingEffect,bagCount:state.bagCount,
      hand:self?.hand||[],ghost:self?.ghost||false,
      board:state.board.map(stack=>stack.map(piece=>({animal:piece.animal,ownerSeat:seatOf(piece.owner)===null?null:seatOf(piece.owner)+1}))),
      recentLog:(state.log||[]).slice(-10).map(entry=>entry.text),winner:state.winner||null,aiThinking:!!bots[seat]?.busy,
    };
    if(state.started&&self){
      if(tracker.started&&tracker.lastTurnSeat===seat&&currentTurnSeat!==seat)tracker.ownTurns++;
      const eaglePlays=newEntries.filter(entry=>entry.text.startsWith(`${self.name}安排老鷹轉生`)).length;
      const currentCount=(self.hand||[]).filter(animal=>animal==='eagle').length;
      if(!tracker.started){tracker.started=true;tracker.eagleLots=Array.from({length:currentCount},()=>({startTurn:tracker.ownTurns}));}
      else if(currentCount<tracker.eagleLots.length){
        const removed=tracker.eagleLots.length-currentCount;
        for(let i=0;i<removed;i++){
          const lot=tracker.eagleLots.shift();
          if(i<eaglePlays&&lot)summary.eagleHeldTurnSamples.push(Math.max(0,tracker.ownTurns-lot.startTurn));
        }
      }else if(currentCount>tracker.eagleLots.length){
        for(let i=tracker.eagleLots.length;i<currentCount;i++)tracker.eagleLots.push({startTurn:tracker.ownTurns});
      }
      tracker.lastTurnSeat=currentTurnSeat;
    }
    if(state.winner){
      const player=state.players.find(item=>item.seat===seat);
      if(player?.name===state.winner){
        const byChain={};
        for(const animal of player.hand||[]){const chain=animal==='chameleon'?'變色龍':ANIMAL_CHAINS[animal]||'未知';byChain[chain]=(byChain[chain]||0)+1;}
        summary.winnerHand={seat,byChain,total:(player.hand||[]).length};
      }
    }
  }));
  try{
    await bots[0].connect();const hostJoined=bots[0].waitFor(message=>message.type==='joined');
    const hostLobby=bots[0].waitFor(message=>message.type==='state'&&message.state.players.length===1);
    bots[0].send({type:'createRoom',name:bots[0].name});await hostJoined;
    const lobby=await hostLobby;
    const code=lobby.state.code;
    for(let seat=1;seat<4;seat++){
      await bots[seat].connect();const joined=bots[seat].waitFor(message=>message.type==='joined');
      const roomState=bots[seat].waitFor(message=>message.type==='state'&&message.state.players.length===seat+1);
      bots[seat].send({type:'joinRoom',name:bots[seat].name,code});await joined;await roomState;
    }
    const chainsSelected=bots[0].waitFor(message=>message.type==='state'&&message.state.selectedChains?.length===3);
    bots[0].send({type:'selectChains',chainIds:chains});await chainsSelected;
    const gameStarted=bots[0].waitFor(message=>message.type==='state'&&message.state.started);
    bots[0].send({type:'start'});await gameStarted;
    const started=Date.now();
    while(!summary.winner&&summary.turns<turnLimit&&Date.now()-started<20*60*1000)await sleep(100);
    // The counter sees a turn as soon as that player's state arrives. Let that
    // in-flight turn finish before calling a limit hit a stall.
    let cappedTurnId=null;
    if(!summary.winner&&summary.turns>=turnLimit){
      cappedTurnId=summary.lastTurnId;const finishStarted=Date.now();
      while(!summary.winner&&summary.lastTurnId===cappedTurnId&&Date.now()-finishStarted<2*60*1000)await sleep(100);
    }
    if(!summary.winner){
      summary.stalled=true;
      const reason=summary.turns>=turnLimit?(summary.lastTurnId===cappedTurnId?'turn-action-timeout':'turn-limit'):'time-limit';
      summary.stallDetails={reason,turns:summary.turns,lastStates:summary.lastStates};
    }
  } finally {finished=true;for(const bot of bots)bot.close();}
  finishEagleTurn();
  return summary;
}

async function startServer(){
  const port=await reservePort(),child=spawn(process.execPath,[path.join(__dirname,'server.js')],{cwd:__dirname,env:{...process.env,PORT:String(port)},stdio:['ignore','ignore','pipe']});
  let errors='';child.stderr.on('data',chunk=>{errors+=chunk.toString();});
  const url=`ws://127.0.0.1:${port}`;
  try{
    for(let attempt=0;attempt<40;attempt++){
      if(child.exitCode!==null)throw new Error(errors||`遊戲伺服器以狀態 ${child.exitCode} 結束`);
      try{const socket=new WebSocket(url);await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});socket.close();return{child,url};}catch{await sleep(100);}
    }
    throw new Error(`等待遊戲伺服器啟動逾時。${errors}`);
  }catch(error){child.kill();throw error;}
}

async function main(){
  const getArg=(name,fallback)=>{const at=process.argv.indexOf(name);return at>=0?Number(process.argv[at+1]):fallback;};
  if(process.argv.includes('--help')){console.log('用法：node selfplay.js [--games 20] [--chain-set ABC] [--games-per-combo 100] [--turn-limit 300] [--checkpoint-file path --resume]');return;}
  const requestedPerCombo=getArg('--games-per-combo',0),gamesPerCombo=requestedPerCombo>0?Math.floor(requestedPerCombo):0;
  const games=gamesPerCombo?gamesPerCombo*CHAINS.length:Math.max(1,getArg('--games',12)),turnLimit=Math.max(20,getArg('--turn-limit',300));
  const chainSetIndex=process.argv.indexOf('--chain-set');let fixedChains=null;
  if(chainSetIndex>=0){
    const letters=String(process.argv[chainSetIndex+1]||'').toUpperCase();
    const ids=[...letters].map(letter=>letter.charCodeAt(0)-65);
    fixedChains=CHAINS.find(chains=>chains.length===ids.length&&chains.every(id=>ids.includes(id)));
    if(!fixedChains){throw new Error('--chain-set 請使用 ABC、ABD、ACD 或 BCD。');}
  }
  const checkpointIndex=process.argv.indexOf('--checkpoint-file');
  const checkpointFile=checkpointIndex>=0?path.resolve(process.argv[checkpointIndex+1]||''):null;
  const checkpointKey={games,turnLimit,chains:fixedChains||null};
  let results=[];
  if(checkpointFile&&process.argv.includes('--resume')&&fs.existsSync(checkpointFile)){
    const saved=JSON.parse(fs.readFileSync(checkpointFile,'utf8'));
    if(serialize(saved.key)!==serialize(checkpointKey))throw new Error('檢查點的局數、回合上限或食物鏈組合與本次指令不符。');
    results=Array.isArray(saved.results)?saved.results:[];
    console.log(`從檢查點接續：已完成 ${results.length}/${games} 局。`);
  }
  const {child,url}=await startServer();
  try{
    const schedule=fixedChains?Array(games).fill(fixedChains):gamesPerCombo?CHAINS.flatMap(chains=>Array(gamesPerCombo).fill(chains)):Array.from({length:games},()=>CHAINS[Math.floor(Math.random()*CHAINS.length)]);
    for(let index=results.length;index<schedule.length;index++){
      const chains=schedule[index];
      const result=await runGame(url,index,chains,turnLimit);
      if(!result.stalled)delete result.lastStates;
      results.push(result);
      if(checkpointFile)fs.writeFileSync(checkpointFile,JSON.stringify({key:checkpointKey,results}));
      if((index+1)%10===0||(index+1)===schedule.length){
        const combo=chains.map(chain=>String.fromCharCode(65+chain)).join('、');
        console.log(`進度 ${index+1}/${games} 局（${combo}）；最近 ${Math.min(10,index+1)} 局完成`);
      }
    }
  }finally{child.kill();}
  const wins=[0,0,0,0];for(const result of results)if(Number.isInteger(result.winnerSeat))wins[result.winnerSeat]++;
  const completed=results.filter(result=>Number.isInteger(result.winnerSeat)),noSurvivor=results.filter(result=>result.winner==='無人留任').length,stalled=results.filter(result=>result.stalled).length;
  const averageTurns=results.length?results.reduce((sum,result)=>sum+result.turns,0)/results.length:0;
  console.log('\n=== 自動對局摘要 ===');
  console.log(`有勝者 ${completed.length}/${games} 局；平手（全員成為遊魂）${noSurvivor} 局；卡局/達上限 ${stalled} 局；平均 ${averageTurns.toFixed(1)} 回合`);
  console.log('座位勝場：'+wins.map((count,index)=>`座位 ${index+1} ${count} 勝 (${(count/games*100).toFixed(1)}%)`).join('　'));
  const connectionTotals={},winnerHandTotals={},dominantHandCounts={};let winnersWithChainMajority=0;
  for(const result of results){
    for(const [chain,count] of Object.entries(result.connectionsByChain))connectionTotals[chain]=(connectionTotals[chain]||0)+count;
    if(result.winnerHand){
      for(const [chain,count] of Object.entries(result.winnerHand.byChain))winnerHandTotals[chain]=(winnerHandTotals[chain]||0)+count;
      const entries=Object.entries(result.winnerHand.byChain).sort((a,b)=>b[1]-a[1]);
      if(entries.length){dominantHandCounts[entries[0][0]]=(dominantHandCounts[entries[0][0]]||0)+1;if(entries[0][1]>result.winnerHand.total/2)winnersWithChainMajority++;}
    }
  }
  console.log('完成的食物鏈連線次數：'+serialize(connectionTotals));
  const connectionBurstTotals={2:0,3:0,4:0};for(const result of results)for(const count of [2,3,4])connectionBurstTotals[count]+=result.connectionBursts?.[count]||0;
  console.log(`同回合移除多條連線：2 條 ${connectionBurstTotals[2]} 次；3 條 ${connectionBurstTotals[3]} 次；4 條 ${connectionBurstTotals[4]} 次`);
  console.log(`勝者手牌中，單一食物鏈占多數：${winnersWithChainMajority}/${completed.length} 位；最多的食物鏈分布：${serialize(dominantHandCounts)}；勝者手牌棋子合計：${serialize(winnerHandTotals)}`);
  console.log(`平均連線 ${(results.reduce((sum,result)=>sum+result.connections,0)/games).toFixed(1)} 次；抽袋見底 ${results.reduce((sum,result)=>sum+result.bagExhaustions,0)} 次（平均 ${(results.reduce((sum,result)=>sum+result.bagExhaustions,0)/games).toFixed(2)} 次/局）；遊魂復歸 ${results.reduce((sum,result)=>sum+result.revivals,0)} 次；淘汰 ${results.reduce((sum,result)=>sum+result.eliminations,0)} 次`);
  const eagleHoldSamples=results.flatMap(result=>result.eagleHeldTurnSamples),eagleHoldAverage=eagleHoldSamples.length?eagleHoldSamples.reduce((sum,value)=>sum+value,0)/eagleHoldSamples.length:0;
  console.log(`老鷹打出 ${results.reduce((sum,result)=>sum+result.eagleCreations,0)} 枚；已打出老鷹的回合 ${results.reduce((sum,result)=>sum+result.eaglePlayTurns,0)}；其中有連線的回合 ${results.reduce((sum,result)=>sum+result.eagleTurnsWithConnection,0)}；這些回合連線總數 ${results.reduce((sum,result)=>sum+result.eagleConnectionsOnPlayTurns,0)}；老鷹打出前平均在手 ${eagleHoldAverage.toFixed(2)} 個自身回合（${eagleHoldSamples.length} 筆已打出樣本）`);
  for(const result of results.filter(item=>item.stalled)){
    const details=result.stallDetails,last=details?.lastStates?.[0];
    console.log(`卡局明細 第 ${result.gameIndex} 局：${details?.reason}；${details?.turns} 個玩家回合；當前輪到 ${last?.currentSeat} 號席 ${last?.currentPlayer}；狀態 ${serialize({winner:last?.winner,active:last?.active,pendingEffect:last?.pendingEffect,bagCount:last?.bagCount,players:details?.lastStates?.map(item=>({seat:item.seat,hand:item.hand,ghost:item.ghost,aiThinking:item.aiThinking})),board:last?.board,recentLog:last?.recentLog})}`);
    const logs=last?.recentLog||[],actionLogs=logs.filter(text=>/(移動了|附身移動|安排.{1,5}轉生|觸發.*效果)/.test(text)).map(text=>text.replace(/(?:遊魂)?自動測試 \d+-\d+/g,'玩家'));
    const repeated=actionLogs.some((text,index)=>actionLogs.indexOf(text)!==index),employees=(details?.lastStates||[]).filter(item=>!item.ghost).length;
    console.log(`卡局末段 第 ${result.gameIndex} 局：剩餘實習生 ${employees} 人；重複相同行動 ${repeated?'有':'無'}；最近 10 條含連線 ${logs.some(text=>/連線|完成平衡/.test(text))?'有':'無'}；含抽袋見底 ${logs.some(text=>text.includes('靈魂庫已歸零且本次抽取尚未完成'))?'有':'無'}；末段行動 ${serialize(actionLogs.slice(-5))}`);
  }
  const byCombination=new Map();
  results.forEach(result=>{
    const combo=result.chains.map(chain=>String.fromCharCode(65+chain)).join('、');
    if(!byCombination.has(combo))byCombination.set(combo,{games:0,wins:0,noWinner:0,turns:0,connections:0,byChain:{},connectionBursts:{2:0,3:0,4:0},seatWins:[0,0,0,0],winnerHands:{},majorityHands:0,bagExhaustions:0,eagleCreations:0,eaglePlayTurns:0,eagleTurnsWithConnection:0,eagleConnectionsOnPlayTurns:0,eagleHeldTurnSamples:[]});
    const group=byCombination.get(combo);group.games++;if(Number.isInteger(result.winnerSeat)){group.wins++;group.seatWins[result.winnerSeat]++;}else if(result.winner==='無人留任')group.noWinner++;
    group.turns+=result.turns;group.connections+=result.connections;
    for(const count of [2,3,4])group.connectionBursts[count]+=result.connectionBursts?.[count]||0;
    group.bagExhaustions+=result.bagExhaustions;group.eagleCreations+=result.eagleCreations;group.eaglePlayTurns+=result.eaglePlayTurns;
    group.eagleTurnsWithConnection+=result.eagleTurnsWithConnection;group.eagleConnectionsOnPlayTurns+=result.eagleConnectionsOnPlayTurns;group.eagleHeldTurnSamples.push(...result.eagleHeldTurnSamples);
    for(const [chain,count] of Object.entries(result.connectionsByChain))group.byChain[chain]=(group.byChain[chain]||0)+count;
    if(result.winnerHand){
      for(const [chain,count] of Object.entries(result.winnerHand.byChain))group.winnerHands[chain]=(group.winnerHands[chain]||0)+count;
      const entries=Object.entries(result.winnerHand.byChain).sort((a,b)=>b[1]-a[1]);
      if(entries.length&&entries[0][1]>result.winnerHand.total/2)group.majorityHands++;
    }
  });
  console.log('食物鏈組合比較：');
  for(const [combo,group] of byCombination){
    const chainAverages=Object.fromEntries(Object.entries(group.byChain).map(([chain,count])=>[chain,Number((count/group.games).toFixed(2))]));
    const eagleHoldAverage=group.eagleHeldTurnSamples.length?group.eagleHeldTurnSamples.reduce((sum,value)=>sum+value,0)/group.eagleHeldTurnSamples.length:0;
    console.log(`  ${combo}：${group.games} 局；順位勝場 ${serialize(group.seatWins)}；平手 ${group.noWinner}；卡局 ${group.games-group.wins-group.noWinner}；平均連線 ${(group.connections/group.games).toFixed(2)}；各鏈平均連線 ${serialize(chainAverages)}；同回合移除 2/3/4 條 ${group.connectionBursts[2]}/${group.connectionBursts[3]}/${group.connectionBursts[4]} 次；抽袋見底 ${group.bagExhaustions} 次（${(group.bagExhaustions/group.games).toFixed(2)} 次/局）；平均回合 ${(group.turns/group.games).toFixed(1)}；老鷹打出 ${group.eagleCreations} 枚、平均持有 ${eagleHoldAverage.toFixed(2)} 個自身回合（${group.eagleHeldTurnSamples.length} 筆）、打出回合連線 ${group.eagleTurnsWithConnection}/${group.eaglePlayTurns}，連線總數 ${group.eagleConnectionsOnPlayTurns}`);
  }
}

main().catch(error=>{console.error(error.stack||error);process.exitCode=1;});
