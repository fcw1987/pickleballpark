import { createReferenceWorld } from './reference-world.js';
import { createPlayerCoverageOverlay } from './player-coverage-overlay.js';
import { getCoveragePreference } from './player-coverage.js';
import { DepthCameraControls } from './depth-camera.js';
import { updateCoachingUI } from './coaching-ui.js';
import * as THREE from './vendor/three.module.min.js';
import {
    CAMERA_PRESETS,
    COURT_DIMENSIONS,
    FEET_TO_METERS,
    samplePlayBall,
    boardToWorld,

    fitCameraPreset
} from './three-d-core.js';
import { sampleActorPresentation, selectCameraRelativeDirection } from './three-d-presentation.js';
import { loadReferenceAthleteAssets, ReferenceAthleteResources as AthleteResources, createReferenceAthlete as createAthlete, updateReferenceAthlete as updateAthlete } from './reference-athletes.js';
import { activePlayerIds } from './rally-state.js';
import { COURT_ATHLETES, courtAthleteIndex } from './court-athlete-roster.js';
import { loadCourtAthlete } from './emerald-athlete.js';
import { ReadableBall, TerminalEventMarkers } from './three-d-ball.js';
import { terminalCueAtTime, terminalVisualsAtTime } from './terminal-cues.js';
import { chapterAtTime } from './shot-chapters.js';
import { mountShotTimeline } from './shot-timeline.js';

const FALLBACK_PALETTE = Object.freeze({
    ink: '#263449', navy: '#304762', navyLight: '#526d86', navyDark: '#1c2b40',
    green: '#83bc65', greenLight: '#b7dc88', greenDark: '#42775a',
    orange: '#df8b50', orangeLight: '#f4bf78', orangeDark: '#98563e',
    skin: '#efca9c', skinShade: '#ca9978', shoe: '#f5edd8', court: '#648f86',
    kitchen: '#b4c8b0', surround: '#7fa375', line: '#fff6db', ball: '#edee73'
});
const VISUAL = globalThis.PICKLEBOARD_VISUAL || { palette: FALLBACK_PALETTE, render: { pixelScale: 1, maxPixelRatio: 2 } };
const PALETTE = { ...FALLBACK_PALETTE, ...VISUAL.palette };
const DEFAULT_PIXEL_SCALE = [1, 2].includes(Number(VISUAL.render?.pixelScale)) ? Number(VISUAL.render.pixelScale) : 1;

/** Cache only the fixed, multisampled world. Moving actors, ball, shadows and
 * translucent net grid are still rendered live against its restored depth.
 * Uses public Three.js targets/textures; never changes drawing-buffer quality.
 */
function createStaticWorldCache(renderer, scene, world) {
    const originalRender=renderer.render.bind(renderer),size=new THREE.Vector2();
    const cacheScene=new THREE.Scene(),blitScene=new THREE.Scene(),quadGeometry=new THREE.PlaneGeometry(2,2);
    const quadMaterial=new THREE.ShaderMaterial({
        uniforms:{colorMap:{value:null},depthMap:{value:null}},
        vertexShader:'varying vec2 vUv;void main(){vUv=uv;gl_Position=vec4(position.xy,0.,1.);}',
        fragmentShader:`uniform sampler2D colorMap;uniform sampler2D depthMap;varying vec2 vUv;
            void main(){gl_FragColor=texture2D(colorMap,vUv);gl_FragDepth=texture2D(depthMap,vUv).r;
            }`,
        depthTest:true,depthWrite:true,depthFunc:THREE.AlwaysDepth
    });
    const quad=new THREE.Mesh(quadGeometry,quadMaterial);
    quad.name='StaticWorldColorDepth';quad.frustumCulled=false;quad.renderOrder=-10000;quad.visible=false;scene.add(quad);
    const blitQuad=new THREE.Mesh(quadGeometry,quadMaterial);blitQuad.frustumCulled=false;blitScene.add(blitQuad);
    const sourceNet=world.net.getObjectByName('NetMesh'),liveNet=sourceNet.clone();
    liveNet.name='StaticWorldLiveNetGrid';liveNet.matrixAutoUpdate=false;liveNet.visible=false;scene.add(liveNet);
    const resources={targets:new Set(),geometries:new Set([quadGeometry]),materials:new Set([quadMaterial])};
    const context=renderer.getContext();
    const samples=Math.min(context.getParameter(context.SAMPLES),renderer.capabilities.maxSamples),retired=new WeakSet(),cacheMaterials=new Map();
    const stats={builds:0,reuses:0,invalidations:0,lastInvalidation:'initial',width:0,height:0,samples,buildSamples:samples,residentSamples:0,
        estimatedBytes:0,estimatedBuildBytes:0,estimatedPeakBytes:0,residentBytes:0,transientBytes:0,failures:0,bypasses:0,disabledReason:null,disposed:false};
    let target=null,signature=null,disposed=false;
    const retire=value=>{if(value&&!retired.has(value)){retired.add(value);resources.targets.delete(value);value.dispose();}};
    const invalidate=(reason='explicit')=>{if(disposed)return;signature=null;stats.invalidations++;stats.lastInvalidation=reason;};
    // Attribute versions and complete transform/material/light state make edits
    // visible automatically; invalidate() remains available for custom shaders.
    const stateKey=camera=>{
        const key=[camera.layers.mask,...camera.matrixWorld.elements,...camera.projectionMatrix.elements,
            size.x,size.y,renderer.getPixelRatio(),renderer.outputColorSpace,renderer.toneMapping,renderer.toneMappingExposure];
        const background=scene.background;
        key.push(background?.isColor?background.getHex():background?.uuid,background?.version,scene.backgroundIntensity,scene.backgroundBlurriness,scene.backgroundRotation?.x,scene.backgroundRotation?.y,scene.backgroundRotation?.z,
            scene.fog?.color?.getHex(),scene.fog?.near,scene.fog?.far,scene.fog?.density);
        world.group.traverse(object=>{
            key.push(object.uuid,object.visible,object.layers.mask,object.renderOrder,object.center?.x,object.center?.y,...object.matrixWorld.elements);
            if(object.geometry){key.push(object.geometry.uuid,object.geometry.index?.version,object.geometry.drawRange.start,object.geometry.drawRange.count);
                for(const [name,attribute]of Object.entries(object.geometry.attributes))key.push(name,attribute.version);}
            for(const material of object.material?(Array.isArray(object.material)?object.material:[object.material]):[]){
                key.push(material.uuid,material.version,material.visible,material.opacity,material.transparent,material.side,material.depthWrite,material.depthTest,material.depthFunc,material.alphaTest,material.polygonOffset,material.polygonOffsetFactor,material.polygonOffsetUnits,
                    material.color?.r,material.color?.g,material.color?.b,material.emissive?.r,material.emissive?.g,material.emissive?.b,material.emissiveIntensity,material.rotation,material.linewidth,material.vertexColors,material.blending,material.blendSrc,material.blendDst,material.blendEquation,material.premultipliedAlpha,material.colorWrite,material.toneMapped,material.roughness,material.metalness,material.normalScale?.x,material.normalScale?.y);
                for(const name of ['map','alphaMap','lightMap','aoMap','emissiveMap','normalMap']){const map=material[name];
                    if(map)key.push(name,map.uuid,map.version,map.colorSpace,map.rotation,map.offset.x,map.offset.y,map.repeat.x,map.repeat.y,map.center.x,map.center.y,map.wrapS,map.wrapT,map.magFilter,map.minFilter,map.flipY,map.premultiplyAlpha,map.matrixAutoUpdate,...map.matrix.elements);}
            }
        });
        scene.traverseVisible(light=>{if(!light.isLight)return;light.target?.updateMatrixWorld();
            key.push(light.uuid,light.distance,light.decay,light.angle,light.penumbra,light.intensity,light.color.r,light.color.g,light.color.b,...light.matrixWorld.elements,
                light.groundColor?.r,light.groundColor?.g,light.groundColor?.b,...(light.target?.matrixWorld.elements||[]));});
        return key.join('|');
    };
    const cacheFinish=source=>{
        let finish=cacheMaterials.get(source.uuid);
        if(!finish){finish=source.clone();cacheMaterials.set(source.uuid,finish);resources.materials.add(finish);}
        finish.copy(source);
        finish.onBeforeCompile=(shader,renderer)=>{
            source.onBeforeCompile(shader,renderer);
            // The default framebuffer stores display-encoded values BEFORE
            // multisample resolution/blending. Match that order in RGBA8;
            // copying this texture needs no second output conversion.
            shader.fragmentShader=shader.fragmentShader.replace('#include <colorspace_fragment>',
                'gl_FragColor = sRGBTransferOETF( gl_FragColor );');
        };
        finish.customProgramCacheKey=()=>`static-display-cache:${source.customProgramCacheKey()}`;
        finish.needsUpdate=true;return finish;
    };
    const cache={enabled:true,maxBytes:96*1024*1024,maxPeakBytes:192*1024*1024,stats,resources,invalidate,dispose(){
        if(disposed)return;disposed=true;stats.disposed=true;cache.enabled=false;
        renderer.render=originalRender;scene.remove(quad,liveNet);cacheScene.clear();blitScene.clear();
        retire(target);quadGeometry.dispose();for(const material of resources.materials)material.dispose();
        target=null;signature=null;stats.residentBytes=0;cacheMaterials.clear();
    }};
    renderer.render=function(renderScene,camera){
        if(disposed||!cache.enabled||renderScene!==scene||renderer.getRenderTarget()!==null||!world.group.visible||world.group.userData.disposed)
            return originalRender(renderScene,camera);
        // Display-encoded RGBA8 cache fits the current untone-mapped scene.
        // Future HDR/tone, fog or texture backgrounds retain direct rendering.
        if(renderer.outputColorSpace!==THREE.SRGBColorSpace||renderer.toneMapping!==THREE.NoToneMapping||renderer.clippingPlanes.length||renderer.localClippingEnabled||scene.fog||(scene.background&&!scene.background.isColor)){
            stats.bypasses++;stats.disabledReason='tone-mapping-or-clipping';return originalRender(renderScene,camera);
        }
        stats.disabledReason=null;
        renderer.getDrawingBufferSize(size);
        // Keep only resolved RGBA8 color + 32-bit depth between frames. Native
        // MSAA attachments exist just while rebuilding and are then released.
        const estimatedBytes=size.x*size.y*8,estimatedBuildBytes=size.x*size.y*(samples*8+8);
        const estimatedPeakBytes=estimatedBytes+estimatedBuildBytes;
        Object.assign(stats,{width:size.x,height:size.y,estimatedBytes,estimatedBuildBytes,estimatedPeakBytes,
            memoryBudgetBytes:cache.maxBytes,peakMemoryBudgetBytes:cache.maxPeakBytes});
        if(estimatedBytes>cache.maxBytes||estimatedPeakBytes>cache.maxPeakBytes){
            stats.bypasses++;stats.disabledReason='cache-memory-budget';
            retire(target);target=null;signature=null;stats.residentBytes=0;
            return originalRender(renderScene,camera);
        }
        scene.updateMatrixWorld();if(camera.parent===null)camera.updateMatrixWorld();
        const key=stateKey(camera),autoReset=renderer.info.autoReset,worldVisible=world.group.visible,autoMatrix=scene.matrixWorldAutoUpdate;
        if(autoReset)renderer.info.reset();renderer.info.autoReset=false;
        try{
            if(signature!==key){
                if(signature!==null){stats.invalidations++;stats.lastInvalidation='scene-or-view-changed';}
                if(!target||target.width!==size.x||target.height!==size.y){
                    retire(target);target=new THREE.WebGLRenderTarget(size.x,size.y,{samples:0,depthBuffer:true,stencilBuffer:false});
                    target.depthTexture=new THREE.DepthTexture(size.x,size.y,THREE.UnsignedIntType);resources.targets.add(target);
                    quadMaterial.uniforms.colorMap.value=target.texture;quadMaterial.uniforms.depthMap.value=target.depthTexture;
                    stats.residentBytes=estimatedBytes;
                }
                cacheScene.clear();cacheScene.background=scene.background?.clone().convertLinearToSRGB()||null;cacheScene.fog=null;
                cacheScene.backgroundIntensity=scene.backgroundIntensity;cacheScene.backgroundBlurriness=scene.backgroundBlurriness;
                cacheScene.backgroundRotation.copy(scene.backgroundRotation);
                const fixedWorld=world.group.clone(true);fixedWorld.getObjectByName('NetMesh').visible=false;
                fixedWorld.traverse(object=>{if(object.material)object.material=Array.isArray(object.material)?object.material.map(cacheFinish):cacheFinish(object.material);});
                cacheScene.add(fixedWorld);
                scene.traverseVisible(light=>{if(!light.isLight)return;const copy=light.clone();
                    copy.matrixAutoUpdate=false;copy.matrix.copy(light.matrixWorld);copy.matrixWorldNeedsUpdate=true;
                    if(copy.target&&light.target){copy.target.matrixAutoUpdate=false;copy.target.matrix.copy(light.target.matrixWorld);copy.target.matrixWorldNeedsUpdate=true;copy.target.updateMatrixWorld(true);}
                    cacheScene.add(copy);});
                let buildTarget=null;
                try{
                    buildTarget=new THREE.WebGLRenderTarget(size.x,size.y,{samples,depthBuffer:true,stencilBuffer:false});
                    buildTarget.depthTexture=new THREE.DepthTexture(size.x,size.y,THREE.UnsignedIntType);resources.targets.add(buildTarget);
                    stats.transientBytes=estimatedBuildBytes;
                    renderer.setRenderTarget(buildTarget);
                    const gl=renderer.getContext();
                    if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE)throw new Error('World cache framebuffer unavailable.');
                    originalRender(cacheScene,camera);
                    // Switching targets resolves native MSAA. Public Three.js
                    // textures then copy both encoded color and resolved depth
                    // into the small persistent target without resampling.
                    quadMaterial.uniforms.colorMap.value=buildTarget.texture;quadMaterial.uniforms.depthMap.value=buildTarget.depthTexture;
                    renderer.setRenderTarget(target);
                    if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE)throw new Error('Resolved world cache framebuffer unavailable.');
                    originalRender(blitScene,camera);
                }finally{
                    renderer.setRenderTarget(null);retire(buildTarget);stats.transientBytes=0;
                    quadMaterial.uniforms.colorMap.value=target.texture;quadMaterial.uniforms.depthMap.value=target.depthTexture;
                }
                signature=key;stats.builds++;
            }else stats.reuses++;
            // Shader writes the resolved world depth before live solids. The
            // transparent grid stays live so it blends over players correctly.
            liveNet.geometry=sourceNet.geometry;liveNet.material=sourceNet.material;liveNet.matrix.copy(sourceNet.matrixWorld);
            liveNet.matrixWorldNeedsUpdate=true;liveNet.visible=true;
            for(let ancestor=sourceNet;ancestor;ancestor=ancestor.parent)if(!ancestor.visible)liveNet.visible=false;
            world.group.visible=false;quad.visible=true;scene.matrixWorldAutoUpdate=false;
            liveNet.updateMatrixWorld(true);originalRender(scene,camera);
        }catch(error){
            // An optional cache allocation/driver failure must leave playback
            // available through the ordinary renderer, at the same quality.
            cache.enabled=false;stats.failures++;stats.disabledReason='cache-unavailable';stats.lastError=error.message;
            renderer.setRenderTarget(null);world.group.visible=worldVisible;quad.visible=false;liveNet.visible=false;
            scene.matrixWorldAutoUpdate=autoMatrix;retire(target);target=null;signature=null;stats.residentBytes=0;
            originalRender(scene,camera);
        }finally{
            world.group.visible=worldVisible;quad.visible=false;liveNet.visible=false;
            scene.matrixWorldAutoUpdate=autoMatrix;renderer.info.autoReset=autoReset;
        }
    };
    return cache;
}

class ThreeDPlaybackViewer {
    constructor(board) {
        this.board = board;
        this.elements = {
            root: document.getElementById('threeDViewer'),
            canvas: document.getElementById('threeDCanvas'),
            title: document.getElementById('threeDTitle'),
            progress: document.getElementById('threeDProgress'),
            stepLabel: document.getElementById('threeDStepLabel'),
            description: document.getElementById('threeDDescription'),
            shotCue: document.getElementById('threeDShotCue'),
            status: document.getElementById('threeDStatus'),
            playPause: document.getElementById('threeDPlayPause'),
            camera: document.getElementById('threeDCamera'),
            rate: document.getElementById('threeDRate'),
            exit: document.getElementById('threeDExit'),
            enter: document.getElementById('play3dView'),
            loadStatus: document.getElementById('threeDLoadStatus')
        };
        this.session = board.plays.session;
        this.clock = this.session.clock;
        this.active = false;
        this.loadGeneration = 0;
        this.renderLoopId = null;
        this.renderLoopCount = 0;
        this.currentPlay = null;
        this.timeline = null;
        this.playerObjects = new Map();
        this.courtAthletes = [];
        this.coachingPlayer = 'player1';
        this.coverageSamples = {};
        this.coverageContext = null;
        this.coveragePreferenceUnsubscribe = getCoveragePreference().subscribe(() => {
            if (!this.active) return;
            // Update the sectors for the displayed sample immediately. A single
            // animation frame paints them together with the court and athletes.
            if (this.coverageContext) this.playerCoverage?.update(this.coverageContext);
            this.startRenderLoop();
        });
        this.ballObject = null;
        this.lastState = null;
        this.pixelScale = DEFAULT_PIXEL_SCALE;
        this.gradientMap = null;
        this.boundResize = () => this.resize();
        this.boundVisibilityChange = () => {
            // requestAnimationFrame is suspended in background tabs. Discard its
            // timestamp baseline on both edges so hidden time never enters play.
            this.clock.lastTimestamp = null;
            if (document.hidden) {
                if (this.renderLoopId !== null) cancelAnimationFrame(this.renderLoopId);
                this.renderLoopId = null;
            } else if (this.active) this.startRenderLoop();
        };
        this.boundContextLost = event => {
            event.preventDefault();
            // A suspended builder view retains its scene for fast re-entry. A
            // context can still be reclaimed while that canvas is hidden; do
            // not leave the dead renderer available for the reuse path.
            if (!this.scene || event.currentTarget !== this.renderer?.domElement) return;
            if (this.loading) this.cancelLoading();
            else this.exit();
            this.elements.loadStatus.textContent='Graphics were interrupted. Your board is safe. Try 3D View again.';
            this.elements.loadStatus.hidden=false;
        };
        this.bindControls();
        const timelineMount = document.getElementById('threeDTimelineMount');
        this.shotTimeline = timelineMount ? mountShotTimeline({ onAction: (action, value) => this.board.plays.timelineAction(action, value) }) : null;
        if (timelineMount && this.shotTimeline) timelineMount.replaceChildren(this.shotTimeline.element);
        this.updateEntryAvailability();
    }

    bindControls() {
        this.elements.enter.addEventListener('click', () => this.enter());
        this.elements.playPause.addEventListener('click', () => this.togglePlay());
        this.elements.camera.addEventListener('change', event => this.setCamera(event.target.value));
        this.elements.rate.addEventListener('change', event => this.setPlaybackRate(Number(event.target.value)));
        this.elements.exit.addEventListener('click', () => this.exit());
    }

    updateEntryAvailability() {
        this.elements.enter.disabled = Boolean(this.loading) || !this.board.plays?.activePlay;
    }

    cancelLoading() {
        this.loadGeneration += 1;
        this.loadAbort?.abort();this.loadAbort=null;
        const wasLoading = this.loading;
        this.loading=false;
        if (wasLoading && this.scene && !this.active) {
            this.disposeScene();
            this.currentPlay = null; this.timeline = null;
            this.session.owner = 'guided';
            this.elements.root.hidden = true;
            document.body.classList.remove('three-d-active');
        }
        this.elements.enter.removeAttribute('aria-busy');
        this.updateEntryAvailability();
        const suspension=this.loadSuspension;this.loadSuspension=null;
        if (suspension && this.session.resumeSuspension(suspension)) this.board.plays.startPlaybackLoop();
    }

    cancelRenderWork() {
        if (this.renderLoopId !== null) cancelAnimationFrame(this.renderLoopId);
        this.renderLoopId = null;
    }

    renderSessionSample({ coalescePaint = false } = {}) {
        if (!this.scene || !this.currentPlay) return;
        this.applyAtTime(this.clock.elapsed);
        const scene = this.scene;
        if (!coalescePaint) {
            this.pendingSampleScene = null;
            this.renderer?.render(scene, this.camera);
        } else if (this.pendingSampleScene !== scene) {
            // The transport can seek several times before the browser paints.
            // Sample each pose now and submit the last one before the next paint.
            this.pendingSampleScene = scene;
            queueMicrotask(() => {
                if (this.pendingSampleScene !== scene) return;
                this.pendingSampleScene = null;
                if (this.scene === scene && this.active) this.renderer?.render(scene, this.camera);
            });
        }
        this.updateUI();
    }

    // A builder view toggle parks this renderer; leaving the workspace still disposes it.
    suspend() {
        if (!this.active) return false;
        const suspension=this.session.suspend(performance.now(), this.board.plays.timingScale);
        this.board.plays.cancelScheduledWork();
        this.cancelRenderWork(); this.active = false; this.session.owner = 'guided';
        this.elements.root.hidden = true; document.body.classList.remove('three-d-active');
        this.board.plays.applyAtTime(this.clock.elapsed);
        if (this.session.resumeSuspension(suspension)) this.board.plays.startPlaybackLoop();
        return true;
    }
    replaceDefinition(play, timeline) {
        if (play.modelVersion === 2) {
            let sameSource = timeline?.play === play;
            if (!sameSource) {
                try { sameSource = JSON.stringify(timeline?.play) === JSON.stringify(play); }
                catch { sameSource = false; }
            }
            if (!sameSource || play.physicsVersion !== 'play-physics-v2' || timeline?.play?.modelVersion !== 2 || timeline.play.physicsVersion !== play.physicsVersion
                || timeline.modelVersion !== undefined && timeline.modelVersion !== 2
                || timeline.physicsVersion !== undefined && timeline.physicsVersion !== play.physicsVersion) throw new Error('Model 2 replay requires the exact play and its matching versioned timeline.');
        }
        this.currentPlay = play; this.timeline = timeline; this.sceneEnvelope = null;
        for (const [id, actor] of this.playerObjects) actor.userData.handedness = this.board.tokens[id].handedness;
        if (this.renderer) { this.applyAtTime(this.clock.elapsed); this.applyCameraFraming(); this.startRenderLoop(); }
    }
    async enter() {
        const play = this.board.plays?.activePlay;
        if (!play || this.active || this.loading) return false;
        if (this.scene && this.currentPlay === play) {
            this.session.owner = 'replay'; this.active = true;
            this.elements.root.hidden = false; document.body.classList.add('three-d-active');
            this.resize(); this.applyAtTime(this.clock.elapsed); this.updateUI(); this.startRenderLoop();
            return true;
        }
        const snapshot=this.board.plays.snapshot;
        const playbackSuspension = this.session.suspend(performance.now(), this.board.plays.timingScale);
        this.loadSuspension=playbackSuspension;
        this.board.plays.cancelScheduledWork({ preserveTransition: true });
        const generation=++this.loadGeneration;
        const controller=new AbortController();this.loadAbort=controller;
        this.loading=true;
        this.updateEntryAvailability();
        this.elements.enter.setAttribute('aria-busy','true');
        try {
            // Required athlete and foliage artwork must be ready before the
            // startup surface can truthfully reveal a complete court.
            this.actorAssets = await loadReferenceAthleteAssets({signal:controller.signal});
            if(generation!==this.loadGeneration||this.board.plays.activePlay!==play||this.board.plays.snapshot!==snapshot)return false;
            if (new URLSearchParams(location.search).get('athletes') !== 'illustrated') {
                const athletes = await Promise.all(COURT_ATHLETES.map((_, index) => loadCourtAthlete(index,controller.signal)));
                if (generation !== this.loadGeneration || this.board.plays.activePlay !== play || this.board.plays.snapshot !== snapshot) {
                    for (const actor of athletes) actor?.userData.dispose();
                    return false;
                }
                this.courtAthletes = athletes;
            }
            this.currentPlay = play;
            this.timeline = this.board.plays.timeline;
            this.session.owner = 'replay';
            this.elements.root.hidden = false;
            document.body.classList.add('three-d-active');
            this.initializeScene();
            // Cancellation also settles a held image request. The obsolete
            // world's eventual completion cannot attach or render its scene.
            await new Promise((resolve, reject) => {
                const abort = () => reject(controller.signal.reason);
                controller.signal.addEventListener('abort', abort, { once: true });
                Promise.resolve(this.world.ready).then(resolve, reject).finally(() => controller.signal.removeEventListener('abort', abort));
            });
            if(generation!==this.loadGeneration||this.board.plays.activePlay!==play||this.board.plays.snapshot!==snapshot)return false;
            this.applyAtTime(this.clock.elapsed);
            this.setCamera(this.elements.camera.value);
            // The initial shield must reveal a submitted frame. Later view
            // changes keep demand rendering so an immediately cancelled entry
            // does not force a costly GPU frame before the next animation tick.
            if (document.documentElement.hasAttribute('data-court-loading')) this.renderer.render(this.scene, this.camera);
        } catch (error) {
            if(generation!==this.loadGeneration)return false;
            this.disposeScene();
            this.session.owner = 'guided';
            this.board.plays.updateUI();
            this.elements.root.hidden = true;
            document.body.classList.remove('three-d-active');
            this.active = false;
            this.currentPlay = null;
            this.timeline = null;
            this.loadSuspension=null;
            if (this.session.resumeSuspension(playbackSuspension)) this.board.plays.startPlaybackLoop();
            if (this.elements.loadStatus) {
                this.elements.loadStatus.textContent = `3D view unavailable: ${error?.message || 'WebGL could not start.'}`;
                this.elements.loadStatus.hidden = false;
            }
            this.elements.enter.disabled = false;
            this.elements.enter.focus?.();
            return false;
        } finally {
            if(generation===this.loadGeneration){this.loading=false;this.loadAbort=null;
            this.elements.enter.removeAttribute('aria-busy');this.updateEntryAvailability();}
        }
        this.active = true;
        if (this.elements.loadStatus) {
            this.elements.loadStatus.textContent = '';
            this.elements.loadStatus.hidden = true;
        }
        window.addEventListener('resize', this.boundResize);
        document.addEventListener('visibilitychange', this.boundVisibilityChange);
        this.loadSuspension=null;
        this.session.resumeSuspension(playbackSuspension);
        this.startRenderLoop();
        this.updateUI();
        this.elements.playPause.focus?.();
        return true;
    }

    initializeScene() {
        this.scene = new THREE.Scene();
        this.scene.background = new THREE.Color('#79ba69');
        this.camera = new THREE.PerspectiveCamera(48, 1, 0.05, 100);
        this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
        // Ground contact ellipses anchor athletes without a second scene pass.
        this.renderer.shadowMap.enabled = false;
        this.renderer.setPixelRatio(this.renderPixelRatio());
        this.renderer.outputColorSpace = THREE.SRGBColorSpace;
        this.elements.canvas.replaceChildren(this.renderer.domElement);
        this.renderer.domElement.addEventListener('webglcontextlost',this.boundContextLost);

        // Warm sun and cool sky fill expose rounded faces and cream walls.
        // Painted scene grounding stays static; no second shadow-map render pass.
        this.scene.add(new THREE.HemisphereLight('#e8f3ff', '#94aa84', 1.6));
        this.scene.add(new THREE.AmbientLight('#fff9ed', 0.42));
        const key = new THREE.DirectionalLight('#fff2d9', 1.75);
        key.position.set(-3.5, 12, -2.5);
        this.scene.add(key);
        const fill = new THREE.DirectionalLight('#e4f1ff', 1.0);
        fill.position.set(7, 5, 9);
        this.scene.add(fill);
        this.gradientMap = new THREE.DataTexture(new Uint8Array([72, 164, 255]), 3, 1, THREE.RedFormat);
        this.gradientMap.minFilter = THREE.NearestFilter;
        this.gradientMap.magFilter = THREE.NearestFilter;
        this.gradientMap.generateMipmaps = false;
        this.gradientMap.needsUpdate = true;
        this.worldAssetsReady = false;
        this.world = createReferenceWorld(THREE, { palette: PALETTE });
        const loadedWorld=this.world;
        this.world.ready?.then(()=>{if(this.world===loadedWorld&&this.renderer){this.worldAssetsReady=true;this.startRenderLoop();}},()=>{if(this.world===loadedWorld)this.worldAssetsReady=false;});
        this.scene.add(this.world.group);
        if (this.world.dynamicGroup) this.scene.add(this.world.dynamicGroup);
        this.staticWorldCache = createStaticWorldCache(this.renderer, this.scene, this.world);
        this.courtObject = this.world.court;
        this.netObject = this.world.net;
        this.buildPlayers();
        this.buildBall();
        this.playerCoverage = createPlayerCoverageOverlay(THREE);
        this.scene.add(this.playerCoverage.mesh);
        // Orbit changes the whole world view. Render at native resolution;
        // detailed artwork supplies its own pixel edges, without a screen filter.
        this.cameraControls = new DepthCameraControls(this);

        this.resize();
    }

    toonMaterial(color) {
        return new THREE.MeshToonMaterial({ color, gradientMap: this.gradientMap });
    }

    flatMaterial(color) {
        return new THREE.MeshBasicMaterial({ color });
    }

    renderPixelRatio() {
        const cap = Number(VISUAL.render?.maxPixelRatio) || 2;
        return Math.max(1, Math.min(window.devicePixelRatio || 1, cap));
    }

    setPixelScale(scale) {
        if (![1, 2].includes(scale)) throw new RangeError('Pixel scale must be 1 or 2.');
        this.pixelScale = scale;
        if (this.renderer) {
            this.renderer.setPixelRatio(this.renderPixelRatio());
            this.resize();
        }
        return this.pixelScale;
    }


    get emeraldAthlete() { return this.courtAthletes[0]; }

    buildPlayers() {
        this.actorResources=new AthleteResources(this.actorAssets);
        for(let index=1;index<=4;index++) {
            const token=this.board.tokens[`player${index}`];
            const team=token.element.classList.contains('team2-player')?'team2':'team1';
            const actor=this.courtAthletes[courtAthleteIndex(team,index-1)]
                || createAthlete(this.actorResources,team,token.handedness,index-1);
            actor.userData.handedness=token.handedness;
            actor.userData.id=token.id;this.scene.add(actor);this.playerObjects.set(token.id,actor);
        }
    }

    applyAthletes(segment,localTime,trail) {
        const activeIds=activePlayerIds(this.currentPlay);
        for(const [id,actor] of this.playerObjects) {
            actor.visible=activeIds.includes(id);
            if(!actor.visible){delete this.coverageSamples[id];continue;}
            let sample;
            if(segment) sample=sampleActorPresentation({instructionalMovement:true,articulatedMotion:Boolean(actor.userData.courtAthlete),segment,timeline:this.timeline,seconds:segment.startTime+localTime,playerId:id,localTime,cameraPosition:this.camera.position,cameraTarget:this.cameraTarget,handedness:actor.userData.handedness});
            else {
                const position=this.currentPlay.steps[0].positions[id],world=boardToWorld(position);
                const facing={x:0,z:position.y<22?1:-1};
                sample={handedness:actor.userData.handedness,worldPosition:world,bodyFacing:facing,facing,timeSeconds:0,travelPhase:0,viewDirection:selectCameraRelativeDirection(facing,world,this.camera.position,this.cameraTarget),action:'ready',phase:'ready',locomotionFrame:null,paddle:null};
                if(actor.userData.courtAthlete){
                    const segment=this.timeline.segments[0];
                    const initial=segment && sampleActorPresentation({segment,playerId:id,localTime:0,
                        handedness:actor.userData.handedness,instructionalMovement:true,articulatedMotion:true});
                    const offset=side=>({x:world.x+side*.23*facing.z,y:0,z:world.z+.015*facing.z});
                    sample.footTargets=initial?.footTargets || {left:offset(1),right:offset(-1)};
                }
            }
            const isStriker=segment?.shotSemantics?.playerId===id;
            const isIncoming=segment?.nextShotSemantics?.playerId===id;
            const distance=isStriker?Math.abs(localTime-segment.contactTime):isIncoming?Math.abs(segment.duration-localTime):Infinity;
            const window=localTime<segment?.contactTime?0.18:0.22;
            const t=Math.max(0,1-distance/window),weight=t*t*(3-2*t);
            if (actor.userData.courtAthlete) actor.userData.applyPose(sample,weight,trail);
            else updateAthlete(actor,sample,this.camera,weight);
            this.coverageSamples[id] = sample;
        }
    }

    segmentEndpointTime(index) {
        if (index <= 0) return 0;
        return this.timeline.segments[Math.min(index - 1, this.timeline.segments.length - 1)].endTime;
    }

    currentStepIndex() {
        if (!this.timeline || this.clock.elapsed <= 0) return 0;
        const index = this.timeline.segments.findIndex(segment => this.clock.elapsed < segment.endTime - 1e-9);
        return index < 0 ? this.currentPlay.steps.length - 1 : this.timeline.segments[index].index;
    }

    previous() {
        if (!this.active) return false;
        this.board.plays.cancelScheduledWork();
        const target = Math.max(0, this.currentStepIndex() - 1);
        this.session.seek(this.segmentEndpointTime(target));
        this.applyAtTime(this.clock.elapsed);
        this.updateUI();
        this.startRenderLoop();
        return true;
    }

    next() {
        if (!this.active) return false;
        this.board.plays.cancelScheduledWork();
        const target = Math.min(this.currentPlay.steps.length - 1, this.currentStepIndex() + 1);
        this.session.seek(this.segmentEndpointTime(target));
        this.applyAtTime(this.clock.elapsed);
        this.updateUI();
        this.startRenderLoop();
        return true;
    }

    buildBall() {
        this.readableBall=new ReadableBall(this.scene,PALETTE);
        this.ballObject=this.readableBall.object;
    }

    setCamera(name) {
        if (!CAMERA_PRESETS[name] || !this.camera) return false;
        this.cameraPreset = name;
        this.elements.camera.value = name;
        if(this.cameraControls)this.cameraControls.reset(name);
        this.applyCameraFraming();
        if(this.currentPlay&&this.ballObject)this.applyAtTime(this.clock.elapsed);
        this.startRenderLoop();
        return true;
    }

    applyCameraFraming() {
        if (this.cameraControls) {this.cameraControls.apply();return;}
        if (!this.camera || !this.cameraPreset) return;
        const width = Math.max(1, this.elements.canvas.clientWidth);
        const height = Math.max(1, this.elements.canvas.clientHeight);
        const hudHeight = this.elements.root.hidden ? 0 : (this.elements.root.querySelector('.three-d-hud')?.getBoundingClientRect().height || 0);
        const reservedPixels = this.board.courtFirstComposition ? 0 : Math.min(height * 0.8, hudHeight + 24);
        // Include every authored position and shot, so playback never needs camera chasing.
        // Bounds include upright athletes and paddle reach without framing empty scenery.
        const envelope = this.sceneEnvelope || [];
        if (!this.sceneEnvelope) {
        const halfWidth = COURT_DIMENSIONS.widthFeet * FEET_TO_METERS / 2;
        const halfLength = COURT_DIMENSIONS.lengthFeet * FEET_TO_METERS / 2;
        for (const x of [-halfWidth, halfWidth]) for (const z of [-halfLength, halfLength]) envelope.push([x, 0, z]);
        for (const x of [-halfWidth - 0.3, halfWidth + 0.3]) for (const y of [0, 1.2]) envelope.push([x, y, 0]);
        for (const step of this.currentPlay.steps) {
            for (const [id, position] of Object.entries(step.positions)) {
                if (id === 'ball') continue;
                const point = boardToWorld(position);
                for (const x of [-0.7, 0.7]) for (const y of [0, 2.0]) for (const z of [-0.7, 0.7]) {
                    envelope.push([point.x + x, y, point.z + z]);
                }
            }
        }
        for (const segment of this.timeline.segments.filter(item => item.trajectory)) {
            for (let i = 0; i <= 24; i++) {
                const point = segment.trajectory.sample(segment.trajectory.totalDuration * i / 24);
                envelope.push([point.x, point.y + 0.05, point.z]);
            }
        }
        this.sceneEnvelope=envelope;
        }
        const framing = fitCameraPreset(this.cameraPreset, width / height, reservedPixels / height, envelope, {courtFirst:Boolean(this.board.courtFirstComposition),compactLandscape:height<=500&&width/height>=1.35});
        this.camera.clearViewOffset();
        this.camera.aspect = width / height;
        this.camera.fov = framing.fov;
        this.camera.position.fromArray(framing.position);
        this.camera.lookAt(...framing.target);
        this.cameraTarget = {x:framing.target[0],y:framing.target[1],z:framing.target[2]};
        // Shift the optical center into the usable area above the HUD.
        this.camera.setViewOffset(width, height, 0, reservedPixels / 2, width, height);
        this.camera.updateProjectionMatrix();
        this.camera.updateMatrixWorld(true);
        this.updateBallReadability();
        this.cameraFraming = {
            aspect: width / height,
            usableAspect: width / Math.max(1, height - reservedPixels),
            reservedPixels,
            distanceScale: framing.distanceScale,
            position: [...framing.position],
            target: [...framing.target]
        };
    }

    updateBallReadability() {
        if(!this.readableBall||!this.camera)return;
        const time=this.lastState?.elapsed||0;
        const actor=this.playerObjects.get(this.coachingPlayer),sample=this.coverageSamples[this.coachingPlayer];
        let diameter=this.ballObject.userData.minimumCSSDiameter;
        if(this.emeraldCoaching && actor && sample?.strokePose && !sample.unsupportedHighContact){
            // The enlarged tracking dot can hide the entire blade at court zoom.
            // Ease it back to ball scale only while the actual grip meets it.
            const gap=this.ballObject.position.distanceTo(actor.userData.paddleFaceWorld);
            const mix=THREE.MathUtils.smoothstep(gap,.04,.36);
            diameter=THREE.MathUtils.lerp(Math.min(4,diameter),diameter,mix);
        }
        this.readableBall.update(this.camera,this.elements.canvas.clientHeight,time,t=>this.sampleBall(t),this.lastState?.launched,diameter);
    }

    sampleBall(seconds) { return samplePlayBall(this.timeline, seconds); }

    setPlaybackRate(rate) { this.board.plays.setPlaybackRate(rate); this.updateUI(); }
    togglePlay() {
        if (!this.active) return;
        this.board.plays.cancelScheduledWork({preserveTransition:true});
        if (this.session.playing) this.session.pause(performance.now(), this.board.plays.timingScale);
        else this.session.play();
        this.updateUI(); this.startRenderLoop();
    }
    restart() {
        this.board.plays.cancelScheduledWork(); this.session.seek(0);
        this.applyAtTime(0); this.updateUI(); this.startRenderLoop();
    }

    startRenderLoop() {
        if (!this.active || document.hidden || this.renderLoopId !== null) return;
        this.renderLoopCount += 1;
        const frame = timestamp => {
            this.renderLoopId = null;
            if (!this.active || document.hidden) return;
            const elapsed = this.session.tick(timestamp, this.board.plays.timingScale);
            try {
                this.applyAtTime(elapsed);
                this.renderer.render(this.scene, this.camera);
            } catch(error) {
                this.exit();
                this.elements.loadStatus.textContent='Replay could not continue. Your board is safe. Try 3D View again.';
                this.elements.loadStatus.hidden=false;
                return;
            }
            this.updateUI();
            if (this.session.holding && this.session.playing && this.clock.playing) this.board.plays.scheduleHold();
            else if (this.session.playing && this.clock.playing) this.renderLoopId = requestAnimationFrame(frame);
        };
        this.renderLoopId = requestAnimationFrame(frame);
    }

    applyAtTime(seconds) {
        const segment=seconds>0?(this.timeline.segments.find(item=>seconds<item.endTime-1e-9)||this.timeline.segments.at(-1)):null;
        const local=segment?Math.max(0,Math.min(segment.duration,seconds-segment.startTime)):0;
        this.world?.updateCamera?.(this.camera);
        this.world?.updateAtTime?.(seconds);
        const ball=this.sampleBall(seconds);
        const trail=this.courtAthletes.some(Boolean) ? [ball,this.sampleBall(Math.max(0,seconds-.07)),this.sampleBall(Math.max(0,seconds-.16))] : null;
        this.applyAthletes(segment,local,trail);
        this.ballObject.position.set(ball.x,ball.y,ball.z);
        this.lastState={...ball,elapsed:seconds,stepIndex:segment?.index||0};
        const terminalMarkers = terminalVisualsAtTime(this.timeline, seconds);
        if (terminalMarkers.length && !this.terminalMarkers) this.terminalMarkers = new TerminalEventMarkers(this.scene);
        this.terminalMarkers?.update(terminalMarkers);
        this.coverageContext = { board: this.board, timeSeconds: seconds, ball, samples: this.coverageSamples, segment };
        this.playerCoverage?.update(this.coverageContext);
        this.updateBallReadability();
        const hitter=segment?.shotSemantics?.playerId;
        const sample=this.coverageSamples[hitter];
        const recordedHigh=sample?.unsupportedHighContact && sample.strokeLeg===segment.rallyLeg;
        const status=recordedHigh ? segment.step.label+' · recorded above planted reach' :
            segment?`${segment.step.label} · ${ball.phase}`:'Ready';
        if(this.elements.status.textContent!==status)this.elements.status.textContent=status;
        return this.lastState;
    }

    resize() {
        if (!this.renderer || !this.camera) return;
        const width = Math.max(1, this.elements.canvas.clientWidth);
        const height = Math.max(1, this.elements.canvas.clientHeight);
        this.renderer.setSize(width, height, false);
        this.applyCameraFraming();
        this.startRenderLoop();
    }

    updateUI() {
        if (!this.currentPlay) return;
        const index=this.currentStepIndex(),step=this.currentPlay.steps[index];
        const segment=this.timeline.segments.find(item=>this.clock.elapsed<item.endTime-1e-9)||this.timeline.segments.at(-1);
        const cueStep=this.timeline.segments.find(s=>s.rallyLeg===this.lastState?.rallyLeg)?.step;
        updateCoachingUI(this.elements,{playId:this.currentPlay.id,title:`${this.currentPlay.name} · 3D`,stepIndex:index,stepCount:this.currentPlay.steps.length,label:step.label,description:step.description,shotType:cueStep?.shot?.type||step.shot?.type,nextShot:Boolean(cueStep&&cueStep.id!==step.id),phase:this.session.holding?'complete':this.lastState?.phase,elapsed:this.clock.elapsed,eventTime:segment?.startTime||0,terminalEvent:terminalCueAtTime(this.timeline,this.clock.elapsed),loop:true,reducedMotion:this.board.plays.reducedMotion.matches});
        this.elements.rate.value=String(this.clock.playbackRate);
        const playPauseText = this.session.playing ? 'Ⅱ' : '▶';
        if (this.elements.playPause.textContent !== playPauseText) this.elements.playPause.textContent = playPauseText;
        this.elements.playPause.setAttribute('aria-label', this.session.playing ? 'Pause rally' : 'Play rally');
        this.elements.playPause.setAttribute('aria-pressed', String(this.session.playing));
        if (!this.session.playing && this.clock.elapsed === 0) this.elements.status.textContent = 'Ready';
        const chapters = this.board.plays.chapters || [];
        const chapter = chapterAtTime(chapters, this.clock.elapsed);
        this.shotTimeline?.update({ chapters, time: this.clock.elapsed, duration: this.session.duration,
            playing: this.session.playing, busy: Boolean(this.loading), currentShotId: chapter?.shotId || null });
        this.board.onCoachingState?.();
    }

    getState() {
        return {
            active: this.active,
            loop: true, holding: this.session.holding, iteration: this.session.iteration,
            playing: this.session.playing,
            elapsed: this.clock.elapsed,
            playbackRate: this.clock.playbackRate,
            camera: this.cameraPreset,
            playId: this.currentPlay?.id || null,
            playerCount: this.playerObjects.size,
            hasBall: Boolean(this.ballObject),
            artStyle: 'reference-pixel-depth',
            cameraControls: this.cameraControls?.getState(),
            renderLoopCount: this.renderLoopCount,
            pixelScale: this.pixelScale,
            framing: this.cameraFraming ? { ...this.cameraFraming } : null,
            ...(this.currentPlay?.modelVersion === 2 ? { terminalMarkers: this.terminalMarkers?.diagnostics || [] } : {}),
            lastState: this.lastState
        };
    }

    disposeScene() {
        this.terminalMarkers?.dispose(); this.terminalMarkers = null;
        this.playerCoverage?.dispose(); this.playerCoverage = null; this.coverageSamples = {}; this.coverageContext = null;
        this.cameraControls?.dispose();this.cameraControls=null;
        this.renderer?.domElement.removeEventListener('webglcontextlost',this.boundContextLost);
        this.staticWorldCache?.dispose();this.staticWorldCache=null;
        if (this.world) {
            this.scene?.remove(this.world.group);
            if (this.world.dynamicGroup) this.scene?.remove(this.world.dynamicGroup);
            this.world.dispose(); this.world=null;
        }
        this.readableBall?.dispose();this.readableBall=null;
        for (const actor of this.playerObjects.values()) this.scene?.remove(actor);
        this.actorResources?.dispose();this.actorResources=null;
        for (const actor of this.courtAthletes) actor?.userData.dispose();
        this.courtAthletes=[];
        this.scene?.traverse(object => {
            object.geometry?.dispose?.();
            if (Array.isArray(object.material)) object.material.forEach(material => material.dispose());
            else object.material?.dispose?.();
        });
        this.gradientMap?.dispose?.();
        this.renderer?.dispose?.();
        this.renderer?.forceContextLoss?.();
        this.elements.canvas.replaceChildren();
        this.playerObjects.clear();
        this.ballObject = null;
        this.courtObject = null;
        this.netObject = null;
        this.gradientMap = null;
        this.scene = null;
        this.renderer = null;
        this.camera = null;
        this.cameraFraming = null;
        this.sceneEnvelope=null;
    }

    exit({ preservePlayback = true } = {}) {
        if (!this.active && !this.scene) return false;
        const suspension=preservePlayback?this.session.suspend(performance.now(),this.board.plays.timingScale):null;
        if(!preservePlayback)this.session.pause(performance.now(),this.board.plays.timingScale);
        this.board.plays.cancelScheduledWork();
        this.session.owner='guided';
        this.active = false;
        if (this.renderLoopId !== null) cancelAnimationFrame(this.renderLoopId);
        this.renderLoopId = null;
        window.removeEventListener('resize', this.boundResize);
        document.removeEventListener('visibilitychange', this.boundVisibilityChange);
        this.disposeScene();
        this.elements.root.hidden = true;
        document.body.classList.remove('three-d-active');
        this.currentPlay = null;
        this.timeline = null;
        this.board.plays.applyAtTime(this.clock.elapsed);
        this.board.plays.status = this.session.complete ? 'complete' : 'paused';
        this.board.plays.updateUI();
        if(suspension&&this.session.resumeSuspension(suspension))this.board.plays.startPlaybackLoop();
        this.elements.enter.focus?.();
        return true;
    }
}

export { ThreeDPlaybackViewer };
