/** AUTH05C: sole browser game runtime. No public catalog, local Player ID or anonymous results. */
import {playerAuthUI} from './player-auth-ui.js?v=auth05final1';
import {accountPlayability,PlayerAuthError} from './player-auth.js?v=auth05final1';
import {initializeThemeController} from './theme-controller.js';
import {AnswerFeedbackController} from './answer-feedback.js';
import {SwipeController} from './swipe-controller.js';
import {StreakCelebrationController} from './streak-celebration.js';
import {SessionSizePicker} from './session-size-picker.js';
import {ResultCelebrationController} from './result-celebration.js';

const auth = playerAuthUI?.service;
const el = id => document.getElementById(id);
const screens = [el('pre-game-screen'),el('game-screen'),el('end-screen'),el('error-screen')];
const theme = initializeThemeController();
const feedback = new AnswerFeedbackController(el('answer-feedback'));
const streakReward = new StreakCelebrationController(el('streak-celebration'));
const picker = new SessionSizePicker(el('classic-setup-picker'));
const resultCelebration = new ResultCelebrationController({
  cardSurfaces:[...document.querySelectorAll('.floating-card__surface')],
  fireworkBursts:[...document.querySelectorAll('[data-result-firework]')].map(element=>({
    element,core:element.querySelector('[data-firework-core]'),
    particles:[...element.querySelectorAll('[data-firework-particle]')]
  })),
  fireworkExclusions:[
    document.querySelector('#end-screen .result-brand .cosmic-divider'),
    document.querySelector('#end-screen .result-title'),
    document.querySelector('#end-screen .result-score-stage'),
    document.querySelector('#end-screen .result-action-stage'),
    el('theme-switch')
  ].filter(Boolean),
  halo:document.querySelector('[data-result-halo]'),
  dividerStar:document.querySelector('#end-screen .result-brand .cosmic-divider > span'),
  canSchedule:()=>stage==='result' && document.body.dataset.publicView==='result'
});
const humanHint=el('image-card').querySelector('.choice-hint-human');
const aiHint=el('image-card').querySelector('.choice-hint-ai');
const swipe = new SwipeController(el('image-card'),{
  onDecision:choice=>void answer(choice),
  onProgress:(progress,{decisionProgress=null}={})=>{
    const strength=Math.min(1,Math.pow(Math.max(0,Math.min(1,
      Number.isFinite(decisionProgress)?decisionProgress:Math.abs(progress)*3)),.72)*1.04);
    humanHint.style.opacity=String(progress<0?strength:0);
    aiHint.style.opacity=String(progress>0?strength:0);
    humanHint.style.setProperty('--swipe-commit',String(progress<0?strength:0));
    aiHint.style.setProperty('--swipe-commit',String(progress>0?strength:0));
  }
});
const MODES = ['classic','speed-run'];
const DIFFICULTIES = ['easy','medium','hard'];

let mode = 'classic', classicSize = 20, difficulty = 'medium';
let profile = null, game = null, card = null, stage = 'home';
let busy = false, generation = 0, frame = 0, deadline = 0, timerTotal = 0;
let pendingStart = null, pendingAnswer = null, retryOperation = null;

const awaitPaint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const licenceText = profileValue => {
  if (!auth?.session) return 'Zaloguj się lub zarejestruj, aby zagrać.';
  const state = accountPlayability(profileValue);
  if (state==='blocked') return 'Konto jest zablokowane.';
  if (state==='expired') return 'Licencja wygasła. Skontaktuj się z administratorem.';
  if (state==='unregistered') return 'Brak aktywnego profilu gracza.';
  return profileValue.license_kind==='lifetime' ? 'Licencja Lifetime' :
    `Licencja ważna do ${new Date(profileValue.license_expires_at).toLocaleString('pl-PL')}`;
};

function activateScreen(next, view) {
  screens.forEach(screen => {
    const selected = screen === next;
    screen.classList.toggle('is-hidden',!selected);
    screen.setAttribute('aria-hidden',String(!selected));
    screen.inert=!selected;
  });
  document.body.dataset.publicView = view;
  theme?.setVisible(view!=='gameplay');
}

function setSetup(open) {
  for(const [id,show] of [['mode-select-panel',!open],['mode-setup-panel',open]]) {
    const panel=el(id); panel.classList.toggle('is-hidden',!show);
    panel.setAttribute('aria-hidden',String(!show));panel.inert=!show;
  }
  el('mode-setup-title').textContent=mode==='classic'?'Klasyczny':'Speed Run';
  el('classic-setup-picker').classList.toggle('is-hidden',mode!=='classic');
  el('speed-setup-picker').classList.toggle('is-hidden',mode!=='speed-run');
  activateScreen(el('pre-game-screen'),open?'mode-setup':'mode-select');
  stage=open?'setup':'home';
  updateAccessMessage();
  if(open && mode==='classic') requestAnimationFrame(()=>picker.sync(classicSize));
}

function updateAccessMessage() {
  const playable = accountPlayability(profile)==='active' && Boolean(auth?.session);
  const status=el('classic-setup-status');
  status.textContent=licenceText(profile);
  status.classList.toggle('is-error',!playable);
  el('start-button').disabled=busy;
  el('start-button').textContent=playable?'Rozpocznij':'Zaloguj się';
}

function cancelTimer() { if(frame) cancelAnimationFrame(frame);frame=0; }
function setAnswersEnabled(value) {
  el('human-button').disabled=!value;
  el('ai-button').disabled=!value;
  swipe.setEnabled(value);
}
function setProgress(attempts=0,correct=0,lives=0) {
  el('round-counter').textContent=`${attempts+1} / ${classicSize}`;
  el('score').textContent=String(correct);
  el('classic-progress-stat').classList.toggle('is-hidden',mode!=='classic');
  el('speed-lives-stat').classList.toggle('is-hidden',mode!=='speed-run');
  el('speed-lives').textContent='♥ '.repeat(Math.max(0,lives)).trim();
  el('speed-timer').classList.toggle('is-hidden',mode!=='speed-run');
}

function showError(error,retry=null) {
  cancelTimer();setAnswersEnabled(false);busy=false;
  retryOperation=retry;
  el('error-message').textContent=error instanceof PlayerAuthError
    ? ({LOGIN_REQUIRED:'Zaloguj się, aby kontynuować.',ACCOUNT_NOT_ACTIVE:'Konto jest zablokowane lub licencja wygasła.',
        GAME_STATE_CONFLICT:'Nie udało się kontynuować rundy.',PRIVATE_ASSET_UNAVAILABLE:'Obraz jest chwilowo niedostępny.',
        NOT_ENOUGH_IMAGES:'Biblioteka gry ma za mało aktywnych obrazów dla tego trybu.',
        NOT_ENOUGH_PRIVATE_IMAGES:'Biblioteka gry nie jest jeszcze gotowa.'}[error.code] || error.message)
    : 'Nie udało się połączyć z grą. Spróbuj ponownie.';
  activateScreen(el('error-screen'),'error');stage='error';
  el('retry-button').textContent=retry?'Ponów':'Powrót';
}

async function refreshProfile({silent=false}={}) {
  if(!auth?.session) {profile=null;updateAccessMessage();return;}
  profile=null;
  try {const info=await auth.currentAccount();profile=info?.profile||null;}
  catch(error) {
    if (error?.status===401) {profile=null;auth.clear();}
    else if (!silent) {showError(error,()=>refreshProfile());return;}
  }
  updateAccessMessage();
}

function home() {
  ++generation;cancelTimer();setAnswersEnabled(false);feedback.clear();
  streakReward.clear();swipe.resetVisuals();resultCelebration.leave();
  const picture=el('game-image');
  picture.classList.remove('is-ready');
  picture.removeAttribute('src');
  game=null;card=null;pendingAnswer=null;pendingStart=null;retryOperation=null;
  busy=false;setSetup(false);
}

async function start() {
  if(busy) return;
  resultCelebration.leave();
  busy=true;updateAccessMessage();
  try {
    const info=await auth.currentAccount();
    profile=info?.profile||null;
    if(accountPlayability(profile)!=='active') {
      busy=false;updateAccessMessage();
      if(!auth.session) await playerAuthUI.open('login');
      else await playerAuthUI.open('account');
      return;
    }
    // Retain the request key on ambiguous network errors; retries never create extra sessions.
    const setup=mode==='classic'?{mode,cards:classicSize}:{mode,difficulty};
    const setupId=JSON.stringify(setup);
    if(pendingStart?.setupId!==setupId) pendingStart={setupId,key:crypto.randomUUID()};
    game=await auth.game('start',{request_key:pendingStart.key,...setup});
    pendingStart=null;
    card=null;pendingAnswer=null;
    setProgress(0,0,game.lives);
    activateScreen(el('game-screen'),'gameplay');stage='game';
    await loadCard();
  } catch(error) {showError(error,()=>start());}
  finally {busy=false;if(stage==='setup') updateAccessMessage();}
}

async function loadCard() {
  const localGeneration=++generation;
  cancelTimer();feedback.clear();streakReward.clear();setAnswersEnabled(false);
  const picture=el('game-image');
  // CSS starts #game-image at opacity:0. Clear the previous image before
  // fetching and set is-ready only after the new AVIF decoded successfully.
  picture.classList.remove('is-ready');
  picture.removeAttribute('src');
  picture.alt='Ładowanie obrazu do oceny';
  try {
    if(!game?.game_id) throw new Error('Missing game');
    activateScreen(el('game-screen'),'gameplay');stage='game';
    swipe.prepareHidden();
    card=await auth.game('card',{game_id:game.game_id});
    let replacements=0;
    for(;;) {
      picture.removeAttribute('src');
      const preload=new Image();preload.src=card.image_url;
      try {
        await preload.decode();
        if(localGeneration!==generation) return;
        picture.src=card.image_url;
        await picture.decode();
        if(localGeneration!==generation) return;
        picture.alt='Obraz do oceny';
        picture.classList.add('is-ready');
        break;
      } catch {
        if(replacements++>=3) throw new Error('Image decoding failed');
        card=await auth.game('replace_card',{game_id:game.game_id,card_id:card.card_id});
      }
    }
    await awaitPaint();
    await swipe.reveal();
    await awaitPaint();
    if(localGeneration!==generation) return;
    // Reveal after the real image is decoded and painted. SQL starts the Speed deadline here.
    const reveal=await auth.game('reveal',{game_id:game.game_id,card_id:card.card_id});
    if(localGeneration!==generation) return;
    setAnswersEnabled(true);
    if(mode==='speed-run') startTimer(reveal);
  } catch(error) {if(localGeneration===generation)showError(error,()=>loadCard());}
}

function startTimer(reveal) {
  cancelTimer();
  const remaining=Date.parse(reveal.deadline_at)-Date.parse(reveal.server_now);
  if(!Number.isFinite(remaining) || remaining<=0) {void answer('timeout');return;}
  timerTotal=reveal.seconds*1000;
  deadline=performance.now()+remaining;
  const update=()=>{
    const ms=Math.max(0,deadline-performance.now());
    const percent=Math.max(0,Math.min(100,100*ms/timerTotal));
    el('speed-time').textContent=`${(ms/1000).toFixed(1).replace('.',',')} s`;
    el('speed-time-fill').style.width=`${percent}%`;
    el('speed-time-track').setAttribute('aria-valuenow',String(Math.round(percent)));
    el('speed-time-track').setAttribute('aria-valuetext',`${Math.ceil(ms/1000)} sekund`);
    if(ms===0) {frame=0;void answer('timeout');}
    else frame=requestAnimationFrame(update);
  };
  update();
}

async function answer(choice) {
  if(!game?.game_id || !card?.card_id || pendingAnswer) return;
  cancelTimer();setAnswersEnabled(false);
  pendingAnswer={game_id:game.game_id,card_id:card.card_id,choice};
  await sendAnswer();
}

async function sendAnswer() {
  const submitted=pendingAnswer;
  if(!submitted) return;
  try {
    const answerPromise=auth.game('answer',submitted);
    const motion=submitted.choice==='timeout'?swipe.dismiss():swipe.throw(submitted.choice);
    const result=await answerPromise;
    await motion;
    if(pendingAnswer!==submitted) return;
    pendingAnswer=null;
    await feedback.play(result.outcome==='timeout'?'timeout':result.correct===true);
    if(result.streak===3 || result.streak>=10 && result.streak%10===0)
      await streakReward.play(result.streak);
    if(result.finished) {await finish(result);return;}
    setProgress(result.attempts,result.correct_answers,result.lives);
    if(stage==='error') activateScreen(el('game-screen'),'gameplay');
    stage='game';
    await loadCard();
  } catch(error) {showError(error,()=>sendAnswer());}
}

async function finish(result) {
  cancelTimer();setAnswersEnabled(false);
  const final=result.result;
  if(!final || !Number.isInteger(final.attempts)) {
    showError(new Error('Missing server result'),()=>refreshResults());return;
  }
  el('final-score').textContent=`${final.correct_answers} / ${final.attempts}`;
  el('result-accuracy').textContent=`${Number(final.accuracy_percent).toLocaleString('pl-PL')}% poprawnych odpowiedzi`;
  el('result-player-name').textContent=final.player_name;
  el('result-save-status').textContent='Wynik zapisany.';
  const actions=el('result-actions'),replay=el('result-replay-setup');
  actions.hidden=false;actions.inert=false;actions.classList.add('is-active');
  replay.hidden=true;replay.inert=true;replay.classList.remove('is-active');
  activateScreen(el('end-screen'),'result');stage='result';
  resultCelebration.enter();
  game=null;card=null;pendingStart=null;
}

async function refreshResults() {
  if(!auth?.session) return playerAuthUI.open('login');
  const list=el('account-results-list');
  list.hidden=false;list.textContent='Ładowanie wyników…';
  try {
    const data=await auth.game('my_results',{limit:20,offset:0});
    list.replaceChildren();
    if(!data.items?.length) {list.textContent='Nie masz jeszcze wyników.';return;}
    for(const result of data.items) {
      const row=document.createElement('p');
      const date=new Date(result.finished_at).toLocaleDateString('pl-PL');
      row.textContent=`${date} · ${result.mode==='classic'?'Klasyczny':'Speed Run'} · ${result.correct_answers}/${result.attempts} (${result.accuracy_percent}%)`;
      list.append(row);
    }
  } catch(error) {list.textContent=error?.code==='ACCOUNT_NOT_ACTIVE'?'Licencja wygasła lub konto jest zablokowane.':'Nie udało się pobrać wyników.';}
}

function selectOption(selector,attr,value) {
  document.querySelectorAll(selector).forEach(button=>{
    const selected=button.dataset[attr]===String(value);
    button.classList.toggle('is-selected',selected);
    button.setAttribute('aria-pressed',String(selected));
  });
  pendingStart=null;
}

function boot() {
  if(!auth) {showError(new Error('Account unavailable'));return;}
  document.body.classList.add('auth05c-only');
  el('classic-mode-button').addEventListener('click',()=>{mode=MODES[0];setSetup(true);});
  el('speed-run-mode-button').addEventListener('click',()=>{mode=MODES[1];setSetup(true);});
  el('mode-setup-back').addEventListener('click',home);
  document.querySelectorAll('[data-session-size]').forEach(button=>{
    button.disabled=false;
    if(button.closest('#classic-setup-picker')) button.addEventListener('click',()=>{
      classicSize=Number(button.dataset.sessionSize);
      selectOption('#classic-setup-picker [data-session-size]','sessionSize',classicSize);
      picker.sync(classicSize,{animate:true});
    });
  });
  document.querySelectorAll('#speed-setup-picker [data-speed-difficulty]').forEach(button=>{
    button.addEventListener('click',()=>{
      const next=button.dataset.speedDifficulty;
      if(DIFFICULTIES.includes(next)) difficulty=next;
      selectOption('#speed-setup-picker [data-speed-difficulty]','speedDifficulty',difficulty);
    });
  });
  el('start-button').addEventListener('click',()=>void start());
  el('human-button').addEventListener('click',()=>void answer('human'));
  el('ai-button').addEventListener('click',()=>void answer('ai'));
  el('retry-button').addEventListener('click',()=>void(retryOperation?retryOperation():home()));
  el('play-again-button').addEventListener('click',()=>{
    resultCelebration.leave();game=null;pendingStart=null;setSetup(true);
  });
  el('result-home-button').addEventListener('click',home);
  el('account-results').addEventListener('click',()=>void refreshResults());
  window.addEventListener('aoh-account-changed',()=>{
    if(!auth.session) {el('account-results-list').replaceChildren();el('account-results-list').hidden=true;}
    if(stage==='game' && !auth.session) home();
    void refreshProfile({silent:true});
  });
  setAnswersEnabled(false);
  setSetup(false);
  void refreshProfile({silent:true});
}

boot();
