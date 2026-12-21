import test from 'node:test';import assert from 'node:assert/strict';import {plan} from './siyuan-av.mjs';
const row={status:'active',progress:'初稿',nextStep:'',type:'总结',blocker:'',waiting:true};const base={status:'进行中',progress:'初稿',nextStep:'',type:'总结',blocker:''};const saved={local:base,remote:base};
test('independent AV edits and project changes merge',()=>{const p=plan(saved,{...row,progress:'修改稿'},{...base,nextStep:'检查'});assert.equal(p.next.nextStep,'检查');assert.deepEqual(p.write,{progress:'修改稿'});});
test('never silently replace competing edits',()=>assert.throws(()=>plan(saved,{...row,progress:'另一版'},{...base,progress:'第三版'})));
test('preserve prior notes during migration',()=>{const remote={...base,nextStep:'已有记录'};assert.deepEqual(plan({local:base,remote},row,remote).write,{})});
test('AV completion clears waiting and unknown status fails closed',()=>{const p=plan(saved,row,{...base,status:'已完成'});assert.equal(p.next.status,'archived');assert.equal(p.next.waiting,false);assert.throws(()=>plan(saved,row,{...base,status:'终止'}))});
