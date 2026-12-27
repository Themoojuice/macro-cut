// MacroCut app: the parts live in js/app/*.js. Each part's top level only declares things; its init() does the
// wiring, and the inits run here in this order (the order the code was written in, which some wiring relies on).
import { initBase } from './app/base.js';
import { initClip } from './app/clip.js';
import { initTimeline } from './app/timeline.js';
import { initControls } from './app/controls.js';
import { initFreeze } from './app/freeze.js';
import { initReplay } from './app/replay.js';
import { initSound } from './app/sound.js';
import { initStills } from './app/stills.js';
import { initBestBits } from './app/bestbits.js';
import { initLightTools } from './app/lighttools.js';
import { initSpider } from './app/spider.js';
import { initExport } from './app/export.js';
import { initBatch } from './app/batch.js';
import { initClips } from './app/clips.js';
import { initHistory } from './app/history.js';
import { initBoot } from './app/boot.js';

initBase();
initClip();
initTimeline();
initControls();
initFreeze();
initReplay();
initSound();
initStills();
initBestBits();
initLightTools();
initSpider();
initExport();
initBatch();
initClips();
initHistory();
initBoot();
