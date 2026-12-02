import { test, expect } from './helpers/offline-app.mjs';
import { settleBuilderStartup, openIntentTab } from './helpers/builder-navigation.mjs';

async function openPark(page, url='/index.html') {
  await page.goto(url);
  await settleBuilderStartup(page);
  await expect.poll(()=>page.evaluate(()=>playBuilder.view==='3d' && Boolean(pickleboard.threeD?.renderer))).toBe(true);
}

test('phone authoring acts on the physical half of the court and preserves a baseline target',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await openPark(page);
  await page.evaluate(()=>playBuilder.action('editShot',{field:'target',value:{x:15,y:0}}));
  await page.getByRole('button',{name:'Edit shot',exact:true}).click();
  await openIntentTab(page,'Target');
  await page.locator('[data-action=target-preset][data-direction=wide]').click();
  expect(await page.evaluate(()=>playBuilder.selectedShot.target)).toEqual({x:17,y:0});
  await page.locator('[data-action=target-preset][data-direction=middle]').click();
  expect(await page.evaluate(()=>playBuilder.selectedShot.target)).toEqual({x:13,y:0});
  await page.locator('[data-action=target-preset][data-direction=centerline]').click();
  expect(await page.evaluate(()=>playBuilder.selectedShot.target)).toEqual({x:10,y:0});
});

test('switching from singles planner uses one active player per end in the menu, 3D and 2D',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await openPark(page);
  await page.evaluate(async()=>{
    await playBuilder.setWorkspace('planner');
    pickleboard.setGameMode('singles');
    pickleboard.tokens.player2.handedness='left';
    await playBuilder.setWorkspace('builder');
  });
  const snapshot=await page.evaluate(()=>({
    active:[...pickleboard.threeD.playerObjects].filter(([,actor])=>actor.visible).map(([id])=>id),
    hands:playBuilder.document.players.player3.handedness,
    menu:[...document.querySelector('[data-action=edit-hitter]').options].map(o=>o.value),
    session:playBuilder.createShotSession({seed:7}).state.activeIds
  }));
  expect(snapshot).toEqual({active:['player1','player3'],hands:'left',menu:['player1','player3'],session:['player1','player3']});
  await page.evaluate(()=>playBuilder.switchView('2d'));
  for(const id of ['player1','player3']) await expect(page.locator('#'+id+'-actor')).toBeVisible();
  for(const id of ['player2','player4']) await expect(page.locator('#'+id+'-actor')).toBeHidden();
});

test('standalone shot sessions commit once from the normal Park entry point after the server stops',async({page,offlineApp})=>{
  await openPark(page,offlineApp.url+'/index.html');
  await page.evaluate(()=>navigator.serviceWorker.ready);
  await page.waitForFunction(()=>Boolean(navigator.serviceWorker.controller));
  await offlineApp.stop();
  await page.reload();
  await settleBuilderStartup(page);
  const result=await page.evaluate(()=>{
    const source=JSON.stringify(playBuilder.document), elapsed=playBuilder.session.clock.elapsed;
    const session=playBuilder.createShotSession({seed:7});
    const menu=session.options({serveMethod:'volley'}), serve=menu.choices.find(option=>option.action==='serve');
    if(!serve) throw new Error(JSON.stringify(menu.unavailable));
    const committed=session.commit(menu.stateId,serve.id);
    const duplicate=session.commit(menu.stateId,serve.id);
    const receivers=[...new Set(session.options({family:'return'}).choices.map(choice=>choice.actor))];
    return {committed:committed.ok,duplicate:duplicate.reason,receivers,unchanged:source===JSON.stringify(playBuilder.document) && elapsed===playBuilder.session.clock.elapsed};
  });
  expect(result).toEqual({committed:true,duplicate:'stale-checkpoint',receivers:['player3'],unchanged:true});
});
