import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractOutline } from '../src/index/outline.js'
import type { SymbolInfo } from '../src/index/types.js'

const brief = (s: SymbolInfo) => `${s.kind} ${s.container ? s.container + '.' : ''}${s.name}`

test('typescript outline: functions, classes, methods, types', async () => {
  const src = `
import { x } from './y.js'
export function handleAuth(user: string, retries: number): boolean { return true }
const retry = async (fn: () => void) => fn()
export class Session {
  start(now: Date) {}
  static of(id: string): Session { return new Session() }
}
export interface Config { port: number }
export type Mode = 'live' | 'replay'
export enum Level { Low, High }
`
  const syms = await extractOutline('typescript', src)
  const names = syms.map(brief)
  assert.deepEqual(names, [
    'function handleAuth',
    'function retry',
    'class Session',
    'method Session.start',
    'method Session.of',
    'interface Config',
    'type Mode',
    'enum Level',
  ])
  const handleAuth = syms.find((s) => s.name === 'handleAuth')!
  assert.match(handleAuth.signature!, /user: string, retries: number/)
  assert.match(handleAuth.signature!, /boolean/)
  assert.equal(handleAuth.startLine, 3)
})

test('tsx outline parses components', async () => {
  const src = `
export function App({ title }: { title: string }) {
  return <div>{title}</div>
}
const Button = (props: { onClick: () => void }) => <button />
`
  const syms = await extractOutline('tsx', src)
  assert.deepEqual(syms.map(brief), ['function App', 'function Button'])
})

test('javascript outline', async () => {
  const src = `
function main() {}
const helper = function namedHelper() {}
const arrow = () => {}
class Store {
  get(id) {}
}
`
  const syms = await extractOutline('javascript', src)
  assert.deepEqual(syms.map(brief), [
    'function main',
    'function helper',
    'function arrow',
    'class Store',
    'method Store.get',
  ])
})

test('python outline: functions, classes, methods; nested defs are not methods', async () => {
  const src = `
def top(a, b=1):
    def inner():
        pass
    return inner

class Session:
    def start(self, now):
        pass

    async def stop(self):
        pass
`
  const syms = await extractOutline('python', src)
  assert.deepEqual(syms.map(brief), [
    'function top',
    'function inner',
    'class Session',
    'method Session.start',
    'method Session.stop',
  ])
  const inner = syms.find((s) => s.name === 'inner')!
  assert.equal(inner.container, null)
})

test('go outline: funcs, methods with receiver container, structs, interfaces', async () => {
  const src = `
package server

type Config struct {
	Port int
}

type Handler interface {
	Serve() error
}

func New(cfg Config) *Server { return nil }

func (s *Server) Start(addr string) error { return nil }
`
  const syms = await extractOutline('go', src)
  assert.deepEqual(syms.map(brief), [
    'struct Config',
    'interface Handler',
    'function New',
    'method Server.Start',
  ])
  const start = syms.find((s) => s.name === 'Start')!
  assert.match(start.signature!, /addr string/)
})

test('rust outline: fns, structs, enums, traits, impl methods', async () => {
  const src = `
pub struct Recorder { count: u32 }

pub enum Mode { Live, Replay }

pub trait Sink {
    fn push(&mut self, n: u32);
}

impl Recorder {
    pub fn new() -> Self { Recorder { count: 0 } }
}

fn free_standing(x: i32) -> i32 { x }
`
  const syms = await extractOutline('rust', src)
  assert.deepEqual(syms.map(brief), [
    'struct Recorder',
    'enum Mode',
    'trait Sink',
    'method Sink.push',
    'method Recorder.new',
    'function free_standing',
  ])
})

test('java outline: classes, interfaces, methods, constructors', async () => {
  const src = `
package com.example;

public class Session {
    public Session(String id) {}
    public void start(int port) {}
}

interface Handler {
    void handle();
}
`
  const syms = await extractOutline('java', src)
  assert.deepEqual(syms.map(brief), [
    'class Session',
    'method Session.Session',
    'method Session.start',
    'interface Handler',
    'method Handler.handle',
  ])
})

test('empty and unparseable-ish sources do not throw', async () => {
  assert.deepEqual(await extractOutline('typescript', ''), [])
  const syms = await extractOutline('typescript', 'function broken(((')
  assert.ok(Array.isArray(syms))
})
