const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { chooseTurnPlan, chooseCreate, chooseMove, choosePendingAction, takeAIProfile } = require('./ai');

const PORT = process.env.PORT || 3000;
const rooms = new Map();
const boardLines = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
const animals = [
  { id: 'mole', name: '地鼠', chain: 0, level: 1, trigger: '移動', effect: '放至該格堆疊最下方' },
  { id: 'weasel', name: '黃鼬', chain: 0, level: 2, trigger: '移動', effect: '移動一隻自己以外的動物' },
  { id: 'python', name: '蟒蛇', chain: 0, level: 3, trigger: '揭露', effect: '選擇相鄰格一隻動物放到自己下方' },
  { id: 'rabbit', name: '兔子', chain: 1, level: 1, trigger: '揭露', effect: '自身移動一次' },
  { id: 'fox', name: '赤狐', chain: 1, level: 2, trigger: '揭露', effect: '抽 2 個靈魂，再選 2 個放回靈魂庫' },
  { id: 'eagle', name: '老鷹', chain: 1, level: 3, trigger: '移動後', effect: '將老鷹放到任意一隻動物上方' },
  { id: 'krill', name: '磷蝦', chain: 2, level: 1, trigger: '移動', effect: '將手中的一隻磷蝦放到相鄰空格' },
  { id: 'seal', name: '海豹', chain: 2, level: 2, trigger: '揭露', effect: '抽一個靈魂，再從手中選一個放到自身下方' },
  { id: 'orca', name: '虎鯨', chain: 2, level: 3, trigger: '揭露', effect: '將自身以外一隻動物拿到手中' },
  { id: 'grasshopper', name: '蚱蜢', chain: 3, level: 1, trigger: '移動後', effect: '將自身與手中一個靈魂交換；手中沒有靈魂時不觸發' },
  { id: 'treefrog', name: '樹蛙', chain: 3, level: 2, trigger: '揭露', effect: '將自身與相鄰格一隻動物交換' },
  { id: 'crocodile', name: '鱷魚', chain: 3, level: 3, trigger: '移動後', effect: '選擇經過自身的橫/直/斜線，將線上自身以外的動物放回靈魂庫' },
  { id: 'chameleon', name: '變色龍', chain: 4, level: 0, trigger: '無', effect: '可視為任意等級' },
];
const chainNames = { 0:'食物鏈 A', 1:'食物鏈 B', 2:'食物鏈 C', 3:'食物鏈 D' };
const colors = ['#eb785d', '#4c9b8a', '#6384d8', '#d69a3d'];
const code = () => Math.random().toString(36).slice(2, 6).toUpperCase();
const shuffle = a => { for (let i=a.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[a[i],a[j]]=[a[j],a[i]];} return a; };
function rememberBotVisibleTops(room) {
  room.aiBoardStep??=0;room.lastVisibleTopIds??=new Set();
  const signature=room.board.map(stack=>stack.map(piece=>piece.uid).join(',')).join('|');
  if(room.aiBoardSignature!==signature){room.aiBoardSignature=signature;room.aiBoardStep++;}
  const visibleTopIds=new Set();
  for(const stack of room.board){const top=stack.at(-1);if(top)visibleTopIds.add(top.uid);}
  for(const bot of room.players.filter(player=>player.isBot)){
    bot.knownPieces??=new Map();
    for(const stack of room.board){
      const top=stack.at(-1);
      if(top&&(!room.lastVisibleTopIds.has(top.uid)||!bot.knownPieces.has(top.uid)))bot.knownPieces.set(top.uid,{step:room.aiBoardStep});
      for(const piece of stack)if(piece.owner===bot.id&&!bot.knownPieces.has(piece.uid))bot.knownPieces.set(piece.uid,{step:room.aiBoardStep});
    }
  }
  room.lastVisibleTopIds=visibleTopIds;
}
function aiViewBoard(room,bot) {
  const known=bot?.knownPieces||new Map(),strength=bot?.aiStrength||2,rememberSteps=strength===1?3:strength===2?8:0;
  return room.board.map(stack=>stack.map((piece,index)=>{
    const isTop=index===stack.length-1,isSecond=strength===3&&index===stack.length-2,isOwn=piece.owner===bot?.id,lastSeen=known.get(piece.uid)?.step,remembered=strength<3&&Number.isFinite(lastSeen)&&room.aiBoardStep-lastSeen<=rememberSteps;
    if(isTop||isSecond||isOwn||remembered)return {...piece,effectTriggeredThisTurn:room.effectTriggeredThisTurn?.has(piece.animal)||false};
    return {uid:`unknown-${piece.uid}`,animal:'unknown',level:0,owner:'unknown',unknown:true};
  }));
}
function snapshotBoard(room) {
  return room.board.map(stack=>{const top=stack.at(-1);return top?{animal:top.animal,count:stack.length}:null;});
}
function broadcast(room) {
  rememberBotVisibleTops(room);
  const snapshot=snapshotBoard(room);
  for(const entry of room.log)if(entry&&typeof entry==='object'&&!entry.snapshot)entry.snapshot=snapshot;
  for (const p of room.players) if (p.socket?.readyState === 1) p.socket.send(JSON.stringify({ type:'state', state: publicState(room,p.id) }));
  scheduleBot(room);
}
function publicState(room, viewerId) {
  return { code:room.code, started:room.started, hostId:room.hostId, turn:room.turn, active:room.active,
    players:room.players.map(({id,name,hand,color,connected,isBot,seat,ghost,ghostSoul,aiStrength})=>({id,name,hand:id===viewerId?hand:[],handCount:hand.length,color,connected,isBot:!!isBot,seat,ghost:!!ghost,ghostSoul:ghostSoul||null,aiStrength:isBot?(aiStrength||2):null})),
    board:room.board, bagCount:room.bag.length, log:room.log.slice(-17).map(entry=>typeof entry==='string'?{text:entry,type:'normal',snapshot:snapshotBoard(room)}:{text:entry.text,type:entry.type,action:entry.action||null,snapshot:entry.snapshot||snapshotBoard(room)}), winner:room.winner,
    pendingEffect:room.pendingEffect?{type:room.pendingEffect.type,playerId:room.pendingEffect.playerId,pieceId:room.pendingEffect.pieceId,from:room.pendingEffect.from,animal:room.pendingEffect.animal,targets:room.pendingEffect.targets,lines:room.pendingEffect.lines,...(room.pendingEffect.type==='fox-return'&&room.pendingEffect.playerId===viewerId?{count:room.pendingEffect.count}:{})}:null,
    lineEvents:room.lineEvents||[], eliminationEvent:room.eliminationEvent||null,
    chainOptions:Object.entries(chainNames).map(([id,name])=>({id:Number(id),name,animals:animals.filter(a=>a.chain===Number(id)).map(a=>({id:a.id,name:a.name,level:a.level,count:a.level===1?7:a.level===2?4:2}))})),
    selectedChains:room.selectedChains||null };
}
function note(room, text, type='normal', action=null) { room.log.push({text,type,action,snapshot:snapshotBoard(room)}); }
function draw(room, player, n=1) {
  let remaining=n;
  while(remaining>0){
    while(remaining>0&&room.bag.length){player.hand.push(room.bag.pop());remaining--;}
    if(!remaining)break;
    let returned=0;const candidates=[];
    while(room.bag.length<remaining){
      const tallest=Math.max(0,...room.board.map(stack=>stack.length));
      if(!tallest)break;
      const tiedCells=room.board.map((stack,cell)=>stack.length===tallest?cell:-1).filter(cell=>cell>=0);
      if(tallest>3){
        for(const cell of tiedCells){
          const stack=room.board[cell];
          while(stack.length>3){room.bag.push(stack.pop().animal);returned++;}
          const exposed=stack.at(-1);
          if(exposed&&animals.find(a=>a.id===exposed.animal)?.trigger==='揭露')candidates.push({cell,pieceId:exposed.uid});
        }
      }else{
        const occupiedCells=room.board.map((stack,cell)=>stack.length?cell:-1).filter(cell=>cell>=0);
        for(const cell of occupiedCells){
          const stack=room.board[cell];room.bag.push(stack.pop().animal);returned++;
          const exposed=stack.at(-1);
          if(exposed&&animals.find(a=>a.id===exposed.animal)?.trigger==='揭露')candidates.push({cell,pieceId:exposed.uid});
        }
      }
    }
    if(candidates.length)room.effectQueue.unshift({type:'reveal-group',candidates});
    if(returned){shuffle(room.bag);note(room,`靈魂庫已歸零且本次抽取尚未完成，已依堆疊高度徵收最上方靈魂並重新洗勻。`);}
    if(!returned)break;
  }
}
function drawOpeningHand(room, player) {
  const levelOne = room.bag.map((id,i)=>animals.find(a=>a.id===id)?.level===1?i:-1).filter(i=>i>=0);
  if (!levelOne.length) { draw(room,player,3); return; }
  player.hand.push(room.bag.splice(levelOne[Math.floor(Math.random()*levelOne.length)],1)[0]); draw(room,player,2);
}
function start(room) {
  const countsByLevel={1:7,2:4,3:2};
  if(!room.selectedChains){room.selectedChains=shuffle(Object.keys(chainNames).map(Number)).slice(0,3);}
  const animalTiles=animals.filter(a=>room.selectedChains.includes(a.chain)).flatMap(a=>Array(countsByLevel[a.level]).fill(a.id));
  room.started=true;room.effectTriggeredThisTurn=new Set();room.bag=shuffle([...animalTiles,'chameleon','chameleon','chameleon']);
  room.players.forEach(p=>drawOpeningHand(room,p)); room.turn=Math.floor(Math.random()*room.players.length); room.active=null; draw(room,room.players[room.turn]); note(room,`考核開始！每位實習生起始至少有一枚一級靈魂。${room.players[room.turn].name}開始回合。`);
}
function pieceLevel(piece) {
  return piece.level ?? animals.find(x=>x.id===piece.animal)?.level ?? 0;
}
function canCreate(room, animalId, cell) {
  const a=animals.find(x=>x.id===animalId); if(!a || !Number.isInteger(cell) || cell<0 || cell>=room.board.length) return false;
  const stack=room.board[cell]; if(a.level===1) return stack.length===0;
  if(!stack.length) return animalId==='chameleon';
  const top=stack.at(-1);
  if(top.animal==='chameleon') return true;
  if(animalId==='chameleon') return pieceLevel(top)<3;
  return pieceLevel(top)===a.level-1;
}
function adjacentCells(cell) {
  const x=cell%3,y=Math.floor(cell/3),result=[];
  if(x>0)result.push(cell-1);if(x<2)result.push(cell+1);if(y>0)result.push(cell-3);if(y<2)result.push(cell+3);
  return result;
}
function queueReveal(room, cell, front=false, reason='reveal') {
  const piece=room.board[cell].at(-1);
  if(!piece)return;
  const species=animals.find(a=>a.id===piece.animal);
  if(species?.trigger==='揭露'){
    const task={type:'reveal',cell,pieceId:piece.uid,reason};
    if(front)room.effectQueue.unshift(task);else room.effectQueue.push(task);
  }
}
function findPiece(room, uid) {
  for(let cell=0;cell<room.board.length;cell++){
    const index=room.board[cell].findIndex(piece=>piece.uid===uid);
    if(index>=0)return {cell,index,piece:room.board[cell][index]};
  }
  return null;
}
function placeMovedPiece(room, piece, targetCell) {
  // A piece that is covered can be revealed again later in this effect chain.
  // Let that new reveal trigger its ability even if it already triggered once.
  const coveredTop=room.board[targetCell].at(-1);
  if(coveredTop)room.effectSeen.delete(coveredTop.uid);
  room.board[targetCell].push(piece);
}
function resolvePendingEffects(room, actor) {
  while(room.effectQueue.length){
    const task=room.effectQueue.shift();
    if(task.type==='ghost-start'){
      const ghost=room.players.find(player=>player.id===task.playerId);
      const targets=room.board.map((stack,cell)=>stack.length&&(task.animal==='chameleon'||stack.at(-1)?.animal===task.animal)?cell:-1).filter(cell=>cell>=0);
      if(!ghost||!targets.length){
        if(ghost){
          ghost.ghostSoul=task.animal;
          note(room,`遊魂${ghost.name}找不到可附身的${animals.find(a=>a.id===task.animal)?.name||'動物'}，結束本回合並將手中所有棋子放回靈魂庫。`);
          completeGhostAction(room,ghost);
        }else{room.bag.push(task.animal);shuffle(room.bag);}
        continue;
      }
      room.pendingEffect={type:'ghost-move',playerId:ghost.id,animal:task.animal,targets};
      return;
    }
    if(task.type==='reveal'){
      const exposed=room.board[task.cell].at(-1);
      if(!exposed||exposed.uid!==task.pieceId||room.effectSeen.has(task.pieceId)||room.effectTriggeredThisTurn?.has(exposed.animal))continue;
      room.effectSeen.add(task.pieceId);
      (room.effectTriggeredThisTurn??=new Set()).add(exposed.animal);
      const revealedSpecies=animals.find(a=>a.id===exposed.animal);
      note(room,task.reason==='create'?`第${task.cell+1}格安排轉生的${revealedSpecies?.name||'動物'}觸發揭露效果。`:`第${task.cell+1}格的${revealedSpecies?.name||'棋子'}被揭露。`,'normal',{kind:'effect',cells:[task.cell],animal:exposed.animal});
      if(exposed.animal==='rabbit'){
        room.pendingEffect={type:'rabbit-move',playerId:actor.id,pieceId:exposed.uid,from:task.cell,targets:adjacentCells(task.cell)};
        return;
      }
      if(exposed.animal==='fox'){
        const handSize=actor.hand.length;
        draw(room,actor,2);
        const count=actor.hand.length-handSize;
        if(count){room.pendingEffect={type:'fox-return',playerId:actor.id,pieceId:exposed.uid,count};note(room,`赤狐觸發揭露效果，抽取 ${count} 枚靈魂並選擇交回靈魂庫。`,'normal',{kind:'effect',cells:[task.cell],animal:'fox'});return;}
      }
      if(exposed.animal==='seal'){
        const handSize=actor.hand.length;
        draw(room,actor,1);
        if(actor.hand.length>handSize){room.pendingEffect={type:'seal-select',playerId:actor.id,pieceId:exposed.uid,targets:[]};note(room,`${actor.name}觸發海豹揭露效果，抽取1個靈魂後，正在從手中選擇要放到海豹下方的動物。`,'normal',{kind:'effect',cells:[task.cell],animal:'seal'});return;}
        note(room,'海豹觸發揭露效果，但靈魂庫無法抽取靈魂，能力未執行。');
      }
      if(exposed.animal==='treefrog'){
        const targets=adjacentCells(task.cell).filter(cell=>room.board[cell].length);
        if(targets.length){room.pendingEffect={type:'treefrog-swap',playerId:actor.id,pieceId:exposed.uid,from:task.cell,targets};note(room,'樹蛙觸發揭露效果，選擇相鄰動物交換位置。','normal',{kind:'effect',cells:[task.cell],animal:'treefrog'});return;}
      }
      if(exposed.animal==='orca'){
        const targets=room.board.map((stack,i)=>stack.length&&stack.at(-1).uid!==exposed.uid?i:-1).filter(i=>i>=0);
        if(targets.length){room.pendingEffect={type:'orca-take',playerId:actor.id,pieceId:exposed.uid,targets};note(room,'虎鯨觸發揭露效果，選擇一格拿走動物。','normal',{kind:'effect',cells:[task.cell],animal:'orca'});return;}
      }
      if(exposed.animal==='python'){
        const targets=adjacentCells(task.cell).filter(cell=>room.board[cell].length);
        if(targets.length){room.pendingEffect={type:'python-collect',playerId:actor.id,pieceId:exposed.uid,targets};note(room,'蟒蛇觸發揭露效果，選擇一個相鄰格的動物綁走。','normal',{kind:'effect',cells:[task.cell],animal:'python'});return;}
      }
      // Other reveal effects are handled by their effect-specific resolvers as they are implemented.
      continue;
    }
    if(task.type==='reveal-group'){
      const candidates=task.candidates.filter(({cell,pieceId})=>{
        const top=room.board[cell].at(-1);
        return top?.uid===pieceId&&!room.effectSeen.has(pieceId)&&!room.effectTriggeredThisTurn?.has(top.animal)&&animals.find(a=>a.id===top.animal)?.trigger==='揭露';
      });
      if(candidates.length>1){
        room.pendingEffect={type:'reveal-choice',playerId:actor.id,candidates,targets:candidates.map(c=>c.cell)};
        note(room,'多枚棋子同時觸發揭露效果，請選擇一個效果觸發。','normal',{kind:'effect',cells:candidates.map(candidate=>candidate.cell)});return;
      }
      if(candidates.length===1)room.effectQueue.unshift({type:'reveal',...candidates[0]});
      continue;
    }
    if(task.type==='after-move'){
      const found=findPiece(room,task.pieceId);
      if(!found||found.cell!==task.target)continue;
      if(room.board[found.cell].at(-1)?.uid!==task.pieceId){
        const animal=animals.find(a=>a.id===found.piece.animal)?.name||'棋子';
        note(room,`${animal}移動後效果結算前不在目標格最上方，因此不觸發效果。`,'normal',{kind:'effect',cells:[task.target]});
        continue;
      }
      const triggeredThisTurn=(room.effectTriggeredThisTurn??=new Set());
      if(triggeredThisTurn.has(found.piece.animal))continue;
      triggeredThisTurn.add(found.piece.animal);
      if(found&&found.piece.animal==='mole'&&found.cell===task.target){
        const [mole]=room.board[found.cell].splice(found.index,1);
        room.board[found.cell].unshift(mole);
        note(room,'地鼠移動後觸發效果，放至目標格最下方。','normal',{kind:'effect',cells:[task.target],animal:'mole'});
        queueReveal(room,task.target,true);
      } else if(found&&found.piece.animal==='krill'&&found.cell===task.target){
        const player=room.players.find(q=>q.id===actor.id);
        const targets=adjacentCells(found.cell).filter(i=>room.board[i].length===0);
        if(player?.hand.includes('krill')&&targets.length){
          room.pendingEffect={type:'krill-place',playerId:actor.id,pieceId:found.piece.uid,targets};
          return;
        }
      } else if(found&&found.piece.animal==='weasel'&&found.cell===task.target){
        const targets=room.board.map((stack,i)=>stack.length&&stack.at(-1).uid!==found.piece.uid&&adjacentCells(i).length?i:-1).filter(i=>i>=0);
        if(targets.length){
          room.pendingEffect={type:'weasel-select',playerId:actor.id,pieceId:found.piece.uid,targets};
          return;
        }
      } else if(found&&found.piece.animal==='eagle'&&found.cell===task.target){
        const targets=room.board.map((stack,i)=>stack.length&&stack.at(-1).uid!==found.piece.uid?i:-1).filter(i=>i>=0);
        if(targets.length){room.pendingEffect={type:'eagle-flight',playerId:actor.id,pieceId:found.piece.uid,from:found.cell,targets};return;}
      } else if(found&&found.piece.animal==='grasshopper'&&found.cell===task.target){
        const player=room.players.find(q=>q.id===actor.id);
        if(player?.hand.length){room.pendingEffect={type:'grasshopper-swap',playerId:actor.id,pieceId:found.piece.uid,targets:[]};note(room,'蚱蜢觸發移動後能力，正在選擇要交換的手中靈魂。','normal',{kind:'effect',cells:[found.cell],animal:'grasshopper'});return;}
      } else if(found&&found.piece.animal==='crocodile'&&found.cell===task.target){
        // Crocodile may choose any of the four lines passing through its cell,
        // including a line with no other animals on it.
        const lines=boardLines.filter(line=>line.includes(found.cell));
        if(lines.length){room.pendingEffect={type:'crocodile-line',playerId:actor.id,pieceId:found.piece.uid,targets:[],lines};note(room,'鱷魚觸發移動後能力，正在選擇要清理的路線。','normal',{kind:'effect',cells:[found.cell],animal:'crocodile'});return;}
      }
    }
  }
  finishAction(room,actor);
}
function eliminateAtTurnEnd(room,p) {
  if(p.ghost||p.hand.length<6)return false;
  note(room,`${p.name}回合結束時手中有 ${p.hand.length} 枚靈魂（至少 6 枚），失去成為正職員工的資格並化為遊魂；手中靈魂放回靈魂庫。`);
  room.eliminationEvent={id:room.nextEliminationEventId++,playerName:p.name,handCount:p.hand.length};
  if(p.socket?.readyState===1)p.socket.send(JSON.stringify({type:'eliminated',event:room.eliminationEvent}));
  room.bag.push(...p.hand);p.hand=[];p.ghost=true;p.ghostSoul=null;p.ghostActed=false;shuffle(room.bag);
  return true;
}
function advanceTurn(room, p) {
  const currentIndex=room.players.findIndex(q=>q.id===p.id);
  if(p.ghost&&p.ghostActionInProgress)completeGhostAction(room,p);
  eliminateAtTurnEnd(room,p);
  const activePlayers=room.players.filter(player=>!player.ghost);
  if(activePlayers.length===0){room.winner='無人留任';note(room,'所有實習生都已成為遊魂，無人通過考核。');return;}
  if(room.finalRound&&activePlayers.length>1){
    room.finalRound=null;
    note(room,'遊魂恢復實習生身分，最後一輪取消，考核繼續。');
  } else if(room.finalRound){
    room.finalRound.remaining=room.finalRound.remaining.filter(id=>id!==p.id);
    if(room.finalRound.remaining.length===0){
      room.winner=activePlayers[0]?.name||'無人留任';
      note(room,room.winner==='無人留任'?'最後一輪結束，無人留任。':`${room.winner}通過考核，成為正職員工！`);
      return;
    }
  } else if(activePlayers.length===1){
    const order=room.players.map((_,offset)=>room.players[(currentIndex+1+offset)%room.players.length].id);
    room.finalRound={remaining:order,solePlayerId:activePlayers[0].id};
    note(room,`場上只剩 ${activePlayers[0].name} 一位實習生，最後一輪開始；所有玩家各再行動一次。`);
  }
  if(room.players.length){
    room.turn=(currentIndex+1)%room.players.length;
    room.effectTriggeredThisTurn=new Set();
    const next=room.players[room.turn];
    if(next.ghost){
      room.advanceAfterEffects=next.id;next.ghostActionInProgress=true;
      next.ghostConnectionSuccess=false;
      const handSizeBeforeDraw=next.hand.length;
      draw(room,next,1);
      next.ghostSoul=next.hand.length>handSizeBeforeDraw?next.hand.pop()||null:null;
      if(next.ghostSoul){room.effectQueue.push({type:'ghost-start',playerId:next.id,animal:next.ghostSoul});note(room,`${next.name}開始遊魂回合，公開抽到${animals.find(a=>a.id===next.ghostSoul)?.name||'一枚棋子'}。`,'turn-start');}
      else note(room,`${next.name}開始遊魂回合，但靈魂庫沒有棋子可抽。`,'turn-start');
    } else {draw(room,next,1);note(room,`${next.name}開始回合。`,'turn-start');}
    if(room.effectQueue.length)resolvePendingEffects(room,next);
    else if(next.ghost&&!next.ghostSoul){room.advanceAfterEffects=null;resolveLines(room,next);}
  }
}
function completeGhostAction(room, player) {
  if(!player?.ghost||!player.ghostActionInProgress)return;
  if(player.ghostConnectionSuccess){
    if(player.ghostSoul)player.hand.push(player.ghostSoul);
    player.ghostSoul=null;
    player.ghost=false;
    player.ghostActionInProgress=false;
    player.ghostActed=true;
    player.ghostConnectionSuccess=false;
    if(player.hand.length<4)draw(room,player,4-player.hand.length);
    note(room,`${player.name}完成連線，恢復實習生身分，補充靈魂至手中 4 枚。`,'connection');
    return;
  }
  const returned=[...player.hand];player.hand=[];
  if(player.ghostSoul)returned.push(player.ghostSoul);
  if(returned.length){room.bag.push(...returned);shuffle(room.bag);note(room,`${player.name}完成遊魂回合，將手中 ${returned.length} 枚靈魂放回靈魂庫。`);}
  player.ghostSoul=null;
  player.ghostActionInProgress=false;player.ghostActed=true;
}
function finishAction(room, p) {
  if(room.connectionResolution?.actorId===p.id&&room.connectionResolution.awaitingMove){
    if(room.pendingEffect||room.effectQueue.length)return;
    room.connectionResolution.awaitingMove=false;
    continueConnectionResolution(room,p);
    return;
  }
  if(room.advanceAfterEffects){
    if(!room.pendingEffect&&!room.effectQueue.length){
      const actor=room.players.find(player=>player.id===room.advanceAfterEffects)||p;room.advanceAfterEffects=null;
      resolveLines(room,actor);
    }
    return;
  }
  if(room.active?.created && room.active?.moved){
    room.active=null;room.botPlan=null;
    resolveLines(room,p);
  }
}
function clearConnectionLines(room, lines) {
  const clearedCells=new Set(lines.flatMap(line=>line.cells));
  for(const cell of clearedCells){const piece=room.board[cell].pop();if(piece)room.bag.push(piece.animal);}
  shuffle(room.bag);
  for(const line of lines){
    const event={id:room.nextLineEventId++,cells:line.cells.slice(),kind:line.kind};room.lineEvents.push(event);
    setTimeout(()=>{room.lineEvents=room.lineEvents.filter(e=>e.id!==event.id);broadcast(room);},1500);
    note(room,line.kind==='chameleon'?'三隻變色龍維持平衡，靈魂回歸冥界。':`${chainNames[line.chain]}完成平衡，靈魂回歸冥界。`,'connection',{kind:'connection',cells:line.cells});
  }
}
function passHandsToNextPlayers(room) {
  const employees=room.players.filter(player=>!player.ghost),count=employees.length;if(count<2)return;
  const previousHands=employees.map(player=>player.hand.slice());
  employees.forEach((player,index)=>{player.hand=previousHands[(index-1+count)%count];});
  note(room,'變色龍連線：所有實習生將手牌傳給下一位實習生，遊魂不參與。','connection');
}
function processConnectionRewards(room, actor) {
  while(room.connectionRewardQueue?.length){
    const reward=room.connectionRewardQueue.shift(),recipient=room.players.find(player=>player.id===reward.playerId);
    if(!recipient)continue;
    if(reward.kind==='draw'){
      draw(room,recipient,1);
      note(room,`${recipient.name}因加班抽取 1 枚棋子。`,'connection');
    } else if(recipient.hand.length){
      room.pendingEffect={type:'combo-return',playerId:recipient.id};
      note(room,`${recipient.name}因超額完成，請選擇手中 1 枚棋子放回靈魂庫。`,'connection');
      return;
    } else note(room,`${recipient.name}因超額完成，但手中沒有棋子可放回靈魂庫。`,'connection');
  }
  room.connectionRewardQueue=null;
}
function awardConnectionRewards(room, actor, lineCount) {
  if(!lineCount)return;
  const employees=room.players.filter(player=>!player.ghost),count=employees.length;
  if(!count)return;
  if(actor.ghost){
    room.connectionRewardQueue=employees.map(player=>({kind:'draw',playerId:player.id}));
    processConnectionRewards(room,actor);
    return;
  }
  let startIndex=employees.findIndex(player=>player.id===actor.id);
  if(startIndex<0){
    const actorIndex=room.players.findIndex(player=>player.id===actor.id);
    for(let offset=1;offset<=room.players.length;offset++){
      const previous=room.players[(actorIndex-offset+room.players.length)%room.players.length];
      const employeeIndex=employees.findIndex(player=>player.id===previous.id);
      if(employeeIndex>=0){startIndex=(employeeIndex+1)%count;break;}
    }
  }
  room.connectionRewardQueue=[];
  if(lineCount>=count){
    for(const recipient of employees)if(recipient.id!==actor.id)room.connectionRewardQueue.push({kind:'draw',playerId:recipient.id});
    room.connectionRewardQueue.push({kind:'return',playerId:actor.id});
  }else for(let index=1;index<=lineCount;index++){
    const recipient=employees[((startIndex-index)%count+count)%count];
    room.connectionRewardQueue.push({kind:'draw',playerId:recipient.id});
  }
  processConnectionRewards(room,actor);
}
function findConnectionLines(room) {
  const found=[];
  for(const cells of boardLines){
    const tops=cells.map(c=>room.board[c].at(-1));if(!tops.every(Boolean))continue;
    const isChameleonLine=tops.every(t=>t.animal==='chameleon');let chain=-1;
    if(!isChameleonLine){
      const species=tops.map(t=>animals.find(a=>a.id===t.animal));
      if(species.some(a=>!a||a.chain>=4)||!species.every(a=>a.chain===species[0].chain))continue;
      if(species.map(a=>a.level).sort((a,b)=>a-b).join(',')!=='1,2,3')continue;
      chain=species[0].chain;
    }
    found.push({cells,kind:isChameleonLine?'chameleon':'chain',chain});
  }
  return found;
}
function continueConnectionResolution(room,actor) {
  const resolution=room.connectionResolution;
  if(!resolution||resolution.actorId!==actor.id||room.pendingEffect||room.effectQueue.length)return;
  if(resolution.removedLines<resolution.maxLines){
    const found=findConnectionLines(room);
    if(found.length>1){
      room.pendingEffect={type:'line-choice',playerId:actor.id,lines:found,connectionResolution:true};
      note(room,`${actor.name}同時完成多條連線，請選擇先清除哪一條。`,'normal',{kind:'connection',cells:found.flatMap(line=>line.cells)});
      return;
    }
    if(found.length===1){
      const [line]=found;startConnectionExtraMove(room,actor,line);return;
    }
  }
  const removedLines=resolution.removedLines;
  if(actor.ghost&&actor.ghostActionInProgress&&actor.ghostConnectionSuccess)completeGhostAction(room,actor);
  const eliminated=eliminateAtTurnEnd(room,actor);
  if(removedLines)note(room,`本回合共移除 ${removedLines} 條連線（包含變色龍連線），依此數量結算連線抽取獎勵。`,'connection');
  if(!eliminated&&!actor.ghost)awardConnectionRewards(room,actor,removedLines);
  if(room.pendingEffect||room.effectQueue.length)return;
  completeConnectionResolution(room,actor);
}
function startConnectionExtraMove(room,actor,line){
  clearConnectionLines(room,[line]);
  const resolution=room.connectionResolution;if(!resolution)return;
  resolution.removedLines++;
  if(line.kind==='chameleon')passHandsToNextPlayers(room);
  if(actor.ghost&&actor.ghostActionInProgress)actor.ghostConnectionSuccess=true;
  const targets=room.board.map((stack,cell)=>stack.length?cell:-1).filter(cell=>cell>=0);
  if(targets.length){
    room.pendingEffect={type:'connection-move',playerId:actor.id,targets};
    note(room,`${actor.name}因完成連線獲得額外附身移動，請選擇一隻動物並移至相鄰格。`,'normal',{kind:'effect',cells:line.cells});
  }else{
    note(room,'場上沒有可附身移動的動物，繼續檢查連線。');
    continueConnectionResolution(room,actor);
  }
}
function completeConnectionResolution(room,actor){
  room.connectionRewardQueue=null;room.connectionResolution=null;
  advanceTurn(room,actor);
}
function resolveLines(room, actor) {
  if(!room.connectionResolution||room.connectionResolution.actorId!==actor.id){
    room.connectionResolution={actorId:actor.id,removedLines:0,maxLines:room.players.filter(player=>!player.ghost).length,awaitingMove:false};
  }
  continueConnectionResolution(room,actor);
}
function handle(room,p,msg){
  if(room.winner)return;
  if(msg.type==='ghostMove'){
    const pending=room.pendingEffect;
    if(!pending||pending.type!=='ghost-move'||pending.playerId!==p.id||!p.ghost||!pending.targets.includes(msg.from)||!Number.isInteger(msg.to)||!adjacentCells(msg.from).includes(msg.to))return;
    const source=room.board[msg.from],piece=source.at(-1);
    if(!piece||(pending.animal!=='chameleon'&&piece.animal!==pending.animal)||!p.ghostSoul)return;
    source.pop();placeMovedPiece(room,piece,msg.to);
    room.pendingEffect=null;room.active=null;room.effectQueue=[];room.effectSeen=new Set();room.advanceAfterEffects=p.id;
    note(room,`${p.name}以遊魂身分附身並移動${animals.find(a=>a.id===piece.animal)?.name||'動物'}。`,'normal',{kind:'move',from:msg.from,to:msg.to,animal:piece.animal});
    queueReveal(room,msg.from);
    if(['移動','移動後'].includes(animals.find(a=>a.id===piece.animal)?.trigger))room.effectQueue.push({type:'after-move',pieceId:piece.uid,target:msg.to});
    resolvePendingEffects(room,p);broadcast(room);return;
  }
  if(msg.type==='lineChoice'){
    const pending=room.pendingEffect,line=pending?.lines?.[msg.lineIndex];
    if(!pending||pending.type!=='line-choice'||pending.playerId!==p.id||!Array.isArray(line?.cells))return;
    room.pendingEffect=null;
    startConnectionExtraMove(room,p,line);
    broadcast(room);return;
  }
  if(msg.type==='connectionMove'){
    const pending=room.pendingEffect;
    if(!pending||pending.type!=='connection-move'||pending.playerId!==p.id||!pending.targets.includes(msg.from)||!Number.isInteger(msg.to)||msg.to<0||msg.to>8||!adjacentCells(msg.from).includes(msg.to))return;
    const source=room.board[msg.from],piece=source.at(-1);if(!piece)return;
    source.pop();placeMovedPiece(room,piece,msg.to);
    room.pendingEffect=null;room.effectQueue=[];room.effectSeen=new Set();
    room.connectionResolution.awaitingMove=true;
    queueReveal(room,msg.from);
    if(['移動','移動後'].includes(animals.find(a=>a.id===piece.animal)?.trigger))room.effectQueue.push({type:'after-move',pieceId:piece.uid,target:msg.to});
    note(room,`${p.name}因連線獎勵附身移動${animals.find(a=>a.id===piece.animal)?.name||'動物'}。`,'normal',{kind:'move',from:msg.from,to:msg.to,animal:piece.animal});
    resolvePendingEffects(room,p);broadcast(room);return;
  }
  if(msg.type==='connection-move-skip'){
    const pending=room.pendingEffect;
    if(!pending||pending.type!=='connection-move'||pending.playerId!==p.id)return;
    room.pendingEffect=null;continueConnectionResolution(room,p);broadcast(room);return;
  }
  if(msg.type==='comboReturn'){
    const pending=room.pendingEffect;
    if(!pending||pending.type!=='combo-return'||pending.playerId!==p.id||!Number.isInteger(msg.handIndex)||msg.handIndex<0||msg.handIndex>=p.hand.length)return;
    const [returned]=p.hand.splice(msg.handIndex,1);room.bag.push(returned);shuffle(room.bag);room.pendingEffect=null;
    note(room,`${p.name}因超額完成，將 1 枚棋子放回靈魂庫。`,'connection');
    processConnectionRewards(room,p);
    if(room.pendingEffect||room.effectQueue.length){if(!room.pendingEffect)resolvePendingEffects(room,p);}
    else {room.advanceAfterEffects=null;if(room.connectionResolution)completeConnectionResolution(room,p);else advanceTurn(room,p);}
    broadcast(room);return;
  }
  if(msg.type==='grasshopperSwap'){
    const pending=room.pendingEffect;
    if(!pending||pending.type!=='grasshopper-swap'||pending.playerId!==p.id||!Number.isInteger(msg.handIndex)||msg.handIndex<0||msg.handIndex>=p.hand.length)return;
    const grasshopper=findPiece(room,pending.pieceId);
    if(!grasshopper||grasshopper.piece.animal!=='grasshopper'||room.board[grasshopper.cell].at(-1)?.uid!==grasshopper.piece.uid){room.pendingEffect=null;resolvePendingEffects(room,p);broadcast(room);return;}
    const [chosen]=p.hand.splice(msg.handIndex,1),species=animals.find(a=>a.id===chosen);
    grasshopper.piece.animal=chosen;
    if(species.level===0)delete grasshopper.piece.level;else grasshopper.piece.level=species.level;
    p.hand.push('grasshopper');room.pendingEffect=null;
    note(room,`${p.name}觸發蚱蜢效果，將蚱蜢與手中一個靈魂交換。`,'normal',{kind:'effect',cells:[grasshopper.cell],animal:'grasshopper'});
    queueReveal(room,grasshopper.cell,true);
    resolvePendingEffects(room,p);broadcast(room);return;
  }
  if(msg.type==='crocodileLine'){
    const pending=room.pendingEffect,line=pending?.lines?.[msg.lineIndex],crocodile=pending&&findPiece(room,pending.pieceId);
    if(!pending||pending.type!=='crocodile-line'||pending.playerId!==p.id||!Array.isArray(line)||!crocodile||!line.includes(crocodile.cell))return;
    let removed=0;const candidates=[];
    for(const cell of line){
      if(cell===crocodile.cell)continue;
      const stack=room.board[cell],piece=stack.at(-1);if(!piece)continue;
      stack.pop();room.bag.push(piece.animal);removed++;
      const exposed=stack.at(-1),species=exposed&&animals.find(a=>a.id===exposed.animal);
      if(species?.trigger==='揭露')candidates.push({cell,pieceId:exposed.uid});
    }
    shuffle(room.bag);room.pendingEffect=null;
    note(room,`${p.name}觸發鱷魚效果，將所選直線上${removed}隻其他動物放回靈魂庫。`,'normal',{kind:'effect',cells:line,animal:'crocodile'});
    if(candidates.length)room.effectQueue.unshift({type:'reveal-group',candidates});
    resolvePendingEffects(room,p);broadcast(room);return;
  }
  if(msg.type==='effectMove'){
    const pending=room.pendingEffect;
    if(!pending||pending.playerId!==p.id||!pending.targets.includes(msg.to))return;
    if(pending.type==='krill-place'){
      const handIndex=p.hand.indexOf('krill');
      if(handIndex<0||room.board[msg.to].length){room.pendingEffect=null;resolvePendingEffects(room,p);broadcast(room);return;}
      p.hand.splice(handIndex,1);
      const piece={uid:room.nextPieceId++,animal:'krill',level:1,owner:p.id};
      room.board[msg.to].push(piece);room.pendingEffect=null;
      room.active??={created:false,moved:true};room.active.moved=true;
      note(room,`${p.name}觸發磷蝦效果，安排一隻磷蝦在相鄰空格轉生。`,'normal',{kind:'effect',cells:[msg.to],animal:'krill'});
      resolvePendingEffects(room,p);broadcast(room);return;
    }
    if(pending.type==='reveal-choice'){
      const chosen=pending.candidates.find(candidate=>candidate.cell===msg.to);
      const top=chosen&&room.board[chosen.cell].at(-1);
      if(!chosen||top?.uid!==chosen.pieceId)return;
      room.pendingEffect=null;room.effectQueue.unshift({type:'reveal',...chosen});
      note(room,`${p.name}選擇觸發一個揭露效果。`);
      resolvePendingEffects(room,p);broadcast(room);return;
    }
    if(pending.type==='treefrog-swap'){
      const frog=findPiece(room,pending.pieceId),source=frog&&room.board[frog.cell],destination=room.board[msg.to];
      if(!frog||frog.piece.animal!=='treefrog'||source.at(-1)?.uid!==frog.piece.uid||!pending.targets.includes(msg.to)||!destination?.length)return;
      const [frogTop]=source.splice(-1),[otherTop]=destination.splice(-1);
      source.push(otherTop);destination.push(frogTop);room.pendingEffect=null;
      note(room,`${p.name}觸發樹蛙效果，與第${msg.to+1}格的動物交換位置。`,'normal',{kind:'effect',cells:[frog.cell,msg.to],animal:'treefrog'});
      resolvePendingEffects(room,p);broadcast(room);return;
    }
    if(pending.type==='eagle-flight'){
      const eagle=findPiece(room,pending.pieceId),source=eagle&&room.board[eagle.cell];
      if(!eagle||eagle.piece.animal!=='eagle'||!source)return;
      const destination=room.board[msg.to];
      if(!destination?.length||destination.at(-1)?.uid===pending.pieceId)return;
      const refreshed=findPiece(room,pending.pieceId);
      const previousTop=source.at(-1)?.uid;
      const [bird]=room.board[refreshed.cell].splice(refreshed.index,1);
      destination.push(bird);
      room.pendingEffect=null;
      note(room,`${p.name}觸發老鷹效果，將老鷹放到第${msg.to+1}格動物之上。`,'normal',{kind:'move',from:refreshed.cell,to:msg.to,animal:'eagle',effect:true});
      const top=room.board[refreshed.cell].at(-1);
      if(top&&top.uid!==previousTop)queueReveal(room,refreshed.cell,true);
      resolvePendingEffects(room,p);broadcast(room);return;
    }
    if(pending.type==='orca-take'){
      const stack=room.board[msg.to],taken=stack.at(-1);
      if(!taken)return;
      stack.pop();p.hand.push(taken.animal);room.pendingEffect=null;
      note(room,`${p.name}觸發虎鯨效果，將一隻動物拿到手中。`,'normal',{kind:'effect',cells:[findPiece(room,pending.pieceId)?.cell,msg.to].filter(Number.isInteger),animal:'orca'});
      queueReveal(room,msg.to,true);
      resolvePendingEffects(room,p);broadcast(room);return;
    }
    if(pending.type==='python-collect'){
      if(!pending.targets.includes(msg.to))return;
      const source=room.board[msg.to],moved=source.at(-1),python=findPiece(room,pending.pieceId);
      if(!moved||!python)return;
      source.pop();const stack=room.board[python.cell],currentPython=stack.findIndex(piece=>piece.uid===pending.pieceId);
      stack.splice(currentPython,0,moved);
      room.pendingEffect=null;
      note(room,'蟒蛇將所選相鄰格一隻動物綁至自身下方。','normal',{kind:'effect',cells:[python.cell,msg.to],animal:'python'});
      queueReveal(room,msg.to,true);
      resolvePendingEffects(room,p);broadcast(room);return;
    }
    if(pending.type==='weasel-select'){
      const weasel=findPiece(room,pending.pieceId),stack=room.board[msg.to];
      if(!weasel||stack.at(-1)?.uid===weasel.piece.uid||!stack.length)return;
      const moved=stack.at(-1);
      room.pendingEffect={type:'weasel-target',playerId:p.id,pieceId:moved.uid,from:msg.to,targets:adjacentCells(msg.to),weaselId:pending.pieceId};
      broadcast(room);return;
    }
    if(pending.type==='weasel-target'){
      const source=room.board[pending.from],piece=source.at(-1);
      if(!piece||piece.uid!==pending.pieceId||!pending.targets.includes(msg.to))return;
      source.pop();placeMovedPiece(room,piece,msg.to);room.pendingEffect=null;
      note(room,`${p.name}觸發黃鼬效果，移動一隻其他動物。`,'normal',{kind:'move',from:pending.from,to:msg.to,animal:piece.animal,effect:true});
      queueReveal(room,pending.from);
      const species=animals.find(a=>a.id===piece.animal);
      if(species?.trigger==='移動'||species?.trigger==='移動後')room.effectQueue.push({type:'after-move',pieceId:piece.uid,target:msg.to});
      resolvePendingEffects(room,p);broadcast(room);return;
    }
    if(pending.type!=='rabbit-move')return;
    const piece=room.board[pending.from].at(-1);
    if(!piece||piece.uid!==pending.pieceId){room.pendingEffect=null;resolvePendingEffects(room,p);broadcast(room);return;}
    room.board[pending.from].pop();room.board[msg.to].push(piece);room.pendingEffect=null;
    note(room,`${animals.find(a=>a.id===piece.animal).name}揭露後移動到相鄰格。`,'normal',{kind:'move',from:pending.from,to:msg.to,animal:piece.animal,effect:true});
    queueReveal(room,pending.from,true);
    resolvePendingEffects(room,p);broadcast(room);return;
  }
  if(msg.type==='foxReturn'){
    const pending=room.pendingEffect;
    if(!pending||pending.type!=='fox-return'||pending.playerId!==p.id||!Array.isArray(msg.animals)||msg.animals.length!==pending.count)return;
    const available=new Map();for(const animal of p.hand)available.set(animal,(available.get(animal)||0)+1);
    for(const animal of msg.animals){const count=available.get(animal)||0;if(!count)return;available.set(animal,count-1);}
    const returned=[];
    for(const animal of msg.animals){const index=p.hand.indexOf(animal);returned.push(animal);p.hand.splice(index,1);}
    room.bag.push(...returned);shuffle(room.bag);room.pendingEffect=null;
    const fox=findPiece(room,pending.pieceId);note(room,`${p.name}完成赤狐效果。`,'normal',{kind:'effect',cells:fox?[fox.cell]:[],animal:'fox'});
    resolvePendingEffects(room,p);broadcast(room);return;
  }
  if(msg.type==='sealChoose'){
    const pending=room.pendingEffect;
    if(!pending||pending.type!=='seal-select'||pending.playerId!==p.id||!Number.isInteger(msg.handIndex)||msg.handIndex<0||msg.handIndex>=p.hand.length)return;
    const seal=findPiece(room,pending.pieceId);if(!seal){room.pendingEffect=null;resolvePendingEffects(room,p);broadcast(room);return;}
    const [chosen]=p.hand.splice(msg.handIndex,1);
    const species=animals.find(a=>a.id===chosen),piece={uid:room.nextPieceId++,animal:chosen,...(species.level===0?{}:{level:species.level}),owner:p.id};
    if(p.isBot)p.knownPieces?.set(piece.uid,{step:room.aiBoardStep||0});
    room.board[seal.cell].splice(seal.index,0,piece);room.pendingEffect=null;
    note(room,`${p.name}完成海豹效果。`,'normal',{kind:'effect',cells:[seal.cell],animal:'seal'});
    resolvePendingEffects(room,p);broadcast(room);return;
  }
  if(msg.type==='start'){
    if(p.id===room.hostId && room.players.length>=2 && !room.started){start(room);broadcast(room);}
    return;
  }
  if(msg.type==='selectChains'){
    if(p.id!==room.hostId||room.started||!Array.isArray(msg.chainIds))return;
    const valid=Object.keys(chainNames).map(Number),chosen=[...new Set(msg.chainIds)].filter(id=>valid.includes(id)).slice(0,3);
    const remainder=shuffle(valid.filter(id=>!chosen.includes(id))).slice(0,3-chosen.length);
    room.selectedChains=[...chosen,...remainder];
    note(room,`本局食物鏈已選定：${room.selectedChains.map(id=>chainNames[id]).join('、')}。`);
    broadcast(room);return;
  }
  if(room.pendingEffect)return;
  if(!room.started || room.players[room.turn]?.id!==p.id) return;
  if(p.ghost&&['create','move','skip'].includes(msg.type))return;
  if(msg.type==='create') {
    if(room.active?.created){note(room,'本回合已安排動物轉生，不能再安排。');}
    else if(!p.hand.includes(msg.animal)){note(room,'無法安排轉生：你目前沒有這個動物的靈魂。');}
    else if(!canCreate(room,msg.animal,msg.cell)){note(room,'無法安排轉生：所選格不符合等級規則。');}
    else {
      p.hand.splice(p.hand.indexOf(msg.animal),1); const piece={uid:room.nextPieceId++,animal:msg.animal,...(msg.animal==='chameleon'?{}:{level:animals.find(a=>a.id===msg.animal).level}),owner:p.id}; room.board[msg.cell].push(piece); room.active??={created:false,moved:false};room.active.created=true;
      room.effectQueue=[];room.effectSeen=new Set();queueReveal(room,msg.cell,false,'create');note(room,`${p.name}安排${animals.find(a=>a.id===msg.animal).name}轉生。`,'normal',{kind:'create',cell:msg.cell,animal:msg.animal});resolvePendingEffects(room,p);
    }
  }
  if(msg.type==='move' && !room.active?.moved && Number.isInteger(msg.from) && Number.isInteger(msg.to) && msg.from>=0 && msg.from<9 && msg.to>=0 && msg.to<9 && Math.abs(msg.from%3-msg.to%3)+Math.abs(Math.floor(msg.from/3)-Math.floor(msg.to/3))===1 && room.board[msg.from].length){
    const piece=room.board[msg.from].at(-1),species=animals.find(a=>a.id===piece.animal);
    if(species&&(species.id==='chameleon'||species.level>0)){
      room.board[msg.from].pop();
      placeMovedPiece(room,piece,msg.to);
      room.active??={created:false,moved:false};room.active.moved=true;
      room.effectQueue=[];room.effectSeen=new Set();
      queueReveal(room,msg.from);
      if(species.trigger==='移動'||species.trigger==='移動後')room.effectQueue.push({type:'after-move',pieceId:piece.uid,target:msg.to});
      note(room,species.id==='eagle'?`${p.name}將老鷹移到相鄰格；移動後可將老鷹放到任意一隻動物上方。`:`${p.name}移動了${species.name}。`,'normal',{kind:'move',from:msg.from,to:msg.to,animal:species.id});resolvePendingEffects(room,p);
    }
  }
  if(msg.type==='skip'&&!(room.active?.created&&room.active?.moved)){
    const hadPartialAction=!!(room.active?.created||room.active?.moved);
    draw(room,p,1);note(room,`${p.name}${hadPartialAction?'未完成本回合剩餘行動':'未完成本回合行動'}，抽取 1 枚靈魂並跳過。`);
    room.active=null;room.botPlan=null;
    if(room.effectQueue.length){room.advanceAfterEffects=p.id;resolvePendingEffects(room,p);}
    else resolveLines(room,p);
  }
  broadcast(room);
}
function scheduleBot(room,delay=520){
  if(!room.started||room.winner||room.botScheduled||room.botThinking)return;
  const bot=room.pendingEffect?room.players.find(player=>player.isBot&&player.id===room.pendingEffect.playerId):room.players[room.turn]?.isBot?room.players[room.turn]:null;
  if(!bot)return;
  room.botScheduled=true;
  setTimeout(()=>{room.botScheduled=false;runBotStep(room,bot);},delay);
}
function fallbackBotPlan(room,bot){
  const board=aiViewBoard(room,bot),create=chooseCreate(board,bot.hand,bot.id,room.selectedChains);
  if(create)return{create,move:null,order:'create-first'};
  const move=chooseMove(board,bot.id,bot.hand,room.selectedChains);
  if(move)return{create:null,move,order:'move-first'};
  return null;
}
function firstLegalBotMove(room){
  for(let from=0;from<room.board.length;from++)if(room.board[from].length){
    const to=adjacentCells(from)[0];if(Number.isInteger(to))return{from,to};
  }
  return null;
}
function runBotStep(room,bot){
  if(room.winner||!room.players.includes(bot))return;
  const isPending=room.pendingEffect?.playerId===bot.id;
  if(!isPending&&room.players[room.turn]?.id!==bot.id)return;
  room.botThinking=true;
  const aiStepStarted=process.hrtime.bigint();
  try{
    if(isPending){
      const board=aiViewBoard(room,bot);
      if(room.pendingEffect.type==='ghost-move'){
        const pending=room.pendingEffect,preferred=chooseMove(board,bot.id,bot.hand,room.selectedChains);
        const matchesGhostAnimal=cell=>pending.animal==='chameleon'||board[cell].at(-1)?.animal===pending.animal;
        let move=preferred&&pending.targets.includes(preferred.from)&&matchesGhostAnimal(preferred.from)&&adjacentCells(preferred.from).includes(preferred.to)?preferred:null;
        if(!move){const from=pending.targets.find(cell=>room.board[cell].length&&(pending.animal==='chameleon'||room.board[cell].at(-1)?.animal===pending.animal));if(Number.isInteger(from))move={from,to:adjacentCells(from)[0]};}
        if(move)handle(room,bot,{type:'ghostMove',from:move.from,to:move.to});
        return;
      }
      if(room.pendingEffect.type==='connection-move'){
        const pending=room.pendingEffect,preferred=chooseMove(board,bot.id,bot.hand,room.selectedChains);
        let move=preferred&&pending.targets.includes(preferred.from)&&adjacentCells(preferred.from).includes(preferred.to)?preferred:null;
        if(!move){const from=pending.targets.find(cell=>room.board[cell].length);if(Number.isInteger(from))move={from,to:adjacentCells(from)[0]};}
        if(move)handle(room,bot,{type:'connectionMove',from:move.from,to:move.to});else handle(room,bot,{type:'connection-move-skip'});
        return;
      }
      let action=choosePendingAction(board,bot.hand,room.pendingEffect,bot.id,room.selectedChains);
      if(room.pendingEffect.type==='grasshopper-swap'&&(!action||action.type!=='grasshopperSwap'||!Number.isInteger(action.handIndex)||action.handIndex<0||action.handIndex>=bot.hand.length)){
        if(bot.hand.length)action={type:'grasshopperSwap',handIndex:0};
        else{room.pendingEffect=null;resolvePendingEffects(room,bot);broadcast(room);return;}
      }
      if(!action){
        const pending=room.pendingEffect;
        if(pending.type==='fox-return')action={type:'foxReturn',animals:bot.hand.slice(0,pending.count)};
        else if(pending.type==='seal-select')action={type:'sealChoose',handIndex:0};
        else if(pending.type==='combo-return')action={type:'comboReturn',handIndex:0};
        else if(pending.targets?.length)action={type:'effectMove',to:pending.targets[0]};
      }
      if(action)handle(room,bot,action);
      return;
    }
    if(!room.active?.created){
      if(room.active?.moved){
        const planned=room.botPlan?.playerId===bot.id?room.botPlan.create:null;
        const create=planned&&bot.hand.includes(planned.animal)&&canCreate(room,planned.animal,planned.cell)
          ?planned:chooseCreate(aiViewBoard(room,bot),bot.hand,bot.id,room.selectedChains);
        if(!create){
          note(room,`${bot.name}找不到符合規則的出生位置，抽取1個靈魂並跳過剩餘行動。`);
          draw(room,bot,1);room.active.created=true;room.botPlan=null;finishAction(room,bot);broadcast(room);return;
        }
        room.botPlan={playerId:bot.id,create,order:'create-first'};
        handle(room,bot,{type:'create',animal:create.animal,cell:create.cell});
        return;
      }
      let plan=room.botPlan?.playerId===bot.id?room.botPlan:chooseTurnPlan(aiViewBoard(room,bot),bot.hand,bot.id,room.selectedChains);
      if(!plan)plan=fallbackBotPlan(room,bot);
      if(!plan){handle(room,bot,{type:'skip'});return;}
      room.botPlan={playerId:bot.id,create:plan.create,move:plan.move,order:plan.order};
      const plannedMove=plan.move&&room.board[plan.move.from]?.at(-1)?.animal===plan.move.animal&&adjacentCells(plan.move.from).includes(plan.move.to);
      if(plan.order==='move-first'&&!room.active?.moved){
        const action=plannedMove?plan.move:chooseMove(aiViewBoard(room,bot),bot.id,bot.hand,room.selectedChains);
        if(action){handle(room,bot,{type:'move',from:action.from,to:action.to});return;}
      }
      if(!plan.create||!bot.hand.includes(plan.create.animal)||!canCreate(room,plan.create.animal,plan.create.cell)){
        plan=chooseTurnPlan(aiViewBoard(room,bot),bot.hand,bot.id,room.selectedChains);
        if(!plan)plan=fallbackBotPlan(room,bot);
        if(!plan){handle(room,bot,{type:'skip'});return;}
        room.botPlan={playerId:bot.id,create:plan.create,move:plan.move,order:'create-first'};
      }
      handle(room,bot,{type:'create',animal:room.botPlan.create.animal,cell:room.botPlan.create.cell});
      return;
    }
    if(!room.active?.moved){
      let action=room.botPlan?.playerId===bot.id?room.botPlan.move:null;
      if(!action||!room.board[action.from]?.length||room.board[action.from].at(-1)?.animal!==action.animal||!adjacentCells(action.from).includes(action.to))action=chooseMove(aiViewBoard(room,bot),bot.id,bot.hand,room.selectedChains);
      if(!action)action=firstLegalBotMove(room);
      room.botPlan=null;
      if(action)handle(room,bot,{type:'move',from:action.from,to:action.to});
      else handle(room,bot,{type:'skip'});
    }
  }catch(error){
    console.error('AI turn failed:',error);
  }finally{
    const aiStepMs=Number(process.hrtime.bigint()-aiStepStarted)/1e6,profile=takeAIProfile();
    if(aiStepMs>=150)console.info('[AI PROFILE]',JSON.stringify({bot:bot.name,stepMs:Number(aiStepMs.toFixed(1)),profile}));
    room.botThinking=false;
    scheduleBot(room,520);
  }
}
const server=http.createServer((req,res)=>{const u=new URL(req.url,'http://localhost');let file=u.pathname==='/'?'index.html':u.pathname.slice(1);if(file.includes('..')){res.writeHead(400).end();return;}const target=path.join(__dirname,file);fs.readFile(target,(err,data)=>{if(err){res.writeHead(404).end('Not found');return;}res.setHeader('Content-Type',target.endsWith('.js')?'text/javascript; charset=utf-8':target.endsWith('.css')?'text/css; charset=utf-8':'text/html; charset=utf-8');res.setHeader('Cache-Control','no-store');res.end(data);});});
const wss=new WebSocketServer({server});
wss.on('connection',socket=>{let player=null,room=null;socket.on('message',raw=>{let m;try{m=JSON.parse(raw);}catch{return;}
  if(m.type==='createRoom'||m.type==='joinRoom'){const name=String(m.name||'實習生').trim().slice(0,16)||'實習生';let r;
    if(m.type==='createRoom'){let c;do{c=code();}while(rooms.has(c));r={code:c,players:[],board:Array.from({length:9},()=>[]),bag:[],started:false,turn:0,active:null,hostId:null,log:[],winner:null,finalRound:null,pendingEffect:null,effectQueue:[],effectSeen:new Set(),effectTriggeredThisTurn:new Set(),aiBoardStep:0,aiBoardSignature:null,lastVisibleTopIds:new Set(),nextPieceId:1,lineEvents:[],nextLineEventId:1,eliminationEvent:null,nextEliminationEventId:1,selectedChains:null,advanceAfterEffects:null,botScheduled:false,botThinking:false,botPlan:null};rooms.set(c,r);}
    else r=rooms.get(String(m.code||'').toUpperCase());
    if(!r){socket.send(JSON.stringify({type:'error',message:'找不到這個房間代碼。'}));return;}
    if(r.started||r.players.length>=4){socket.send(JSON.stringify({type:'error',message:'房間已開始或人數已滿。'}));return;}
    const seat=Array.from({length:4},(_,index)=>index).find(index=>!r.players.some(existing=>existing.seat===index));
    player={id:Math.random().toString(36).slice(2),name,seat,color:colors[seat],hand:[],connected:true,socket,isBot:false};room=r;r.players.push(player);r.players.sort((a,b)=>a.seat-b.seat);if(!r.hostId)r.hostId=player.id;
    note(r,`${name}加入轉生局考核。`);socket.send(JSON.stringify({type:'joined',id:player.id}));
    broadcast(r);return;
  }
  if(m.type==='addBot'){
    if(!room||!player){socket.send(JSON.stringify({type:'error',message:'請先加入房間。'}));return;}
    const seat=Number(m.seat);
    if(room.started||room.players.length>=4||!Number.isInteger(seat)||seat<0||seat>3||room.players.some(existing=>existing.seat===seat)){socket.send(JSON.stringify({type:'error',message:'這個位置目前無法加入 AI。'}));return;}
    const aiStrength=[1,2,3].includes(Number(m.aiStrength))?Number(m.aiStrength):2;
    const bot={id:`bot-${room.code}-${seat}-${Math.random().toString(36).slice(2,6)}`,name:`AI 實習生 ${seat+1}`,seat,color:colors[seat],hand:[],connected:true,socket:null,isBot:true,aiStrength,knownPieces:new Map()};
    room.players.push(bot);room.players.sort((a,b)=>a.seat-b.seat);note(room,`${bot.name}加入轉生局考核。`);broadcast(room);return;
  }
  if(room&&player)handle(room,player,m);
 });socket.on('close',()=>{if(room&&player){player.connected=false;note(room,`${player.name}暫時離開房間。`);broadcast(room);}});});
server.listen(PORT,'0.0.0.0',()=>console.log(`Abstract Tabletop is listening on ${PORT}`));


