// Conformance tests for the Lua 5.4 runtime (src/lua/): each case is Lua code checked with Lua's own assert,
// following the behaviour the reference manual describes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LuaState, LuaError, LuaHang, withDeadline, describeLuaError, toJS, fromJS } from '../src/lua/index.mjs';

function run(src, { name = '=test', print } = {}) {
  const out = [];
  const L = new LuaState({ print: print || ((s) => out.push(s)) });
  const r = L.call(L.load(src, name), []);
  return { L, r, out };
}
const lua = (src) => () => { try { run(src); } catch (e) { assert.fail(describeLuaError(e)); } };
const luaError = (src) => { try { run(src); } catch (e) { if (e instanceof LuaError) return e.value; throw e; } return assert.fail('no error'); };

test('lua: integers and floats', lua(`
  assert(math.type(1) == 'integer' and math.type(1.0) == 'float' and math.type('1') == nil)
  assert(1 == 1.0 and 3 / 2 == 1.5 and math.type(4 / 2) == 'float')
  assert(7 // 2 == 3 and math.type(7 // 2) == 'integer' and 7.0 // 2 == 3.0 and math.type(7.0 // 2) == 'float')
  assert(-7 // 2 == -4 and -7 % 3 == 2 and 7 % -3 == -2 and 5.5 % 2 == 1.5 and -5.5 % 2 == 0.5)
  assert(2^10 == 1024 and math.type(2^10) == 'float')
  assert(math.maxinteger + 1 == math.mininteger and math.mininteger - 1 == math.maxinteger)
  assert(math.maxinteger * 2 == -2)
  assert(tostring(1) == '1' and tostring(1.0) == '1.0' and tostring(-0.0) == '-0.0' and tostring(1e15) == '1e+15')
  assert(tostring(0.1 + 0.2) == '0.3' and tostring(1/0) == 'inf' and tostring(-1/0) == '-inf' and tostring(2^63) == '9.2233720368548e+18')
  assert(tostring(math.maxinteger) == '9223372036854775807' and tostring(math.mininteger) == '-9223372036854775808')
  assert(0x10 == 16 and 0xff == 255 and 0x7fffffffffffffff == math.maxinteger and 0xffffffffffffffff == -1)
  assert(1e2 == 100.0 and .5 == 0.5 and 0x.8 == 0.5 and 0x1p4 == 16.0 and 3. == 3.0)
  assert(tonumber('10') == 10 and tonumber(' 0x1F ') == 31 and tonumber('1e1') == 10.0 and tonumber('abc') == nil and tonumber('') == nil)
  assert(tonumber('ff', 16) == 255 and tonumber('zz', 36) == 1295 and tonumber('8', 8) == nil and tonumber('1.5', 10) == nil)
  assert(tonumber('9223372036854775808') == 9.2233720368547758e18 and math.type(tonumber('9223372036854775808')) == 'float')
  assert('10' + 1 == 11 and math.type('10' + 1) == 'integer' and '3.0' * 2 == 6.0 and 10 .. 20 == '1020')
  assert(3 & 5 == 1 and 3 | 5 == 7 and 3 ~ 5 == 6 and ~0 == -1 and 1 << 62 == 4611686018427387904 and 1 << 64 == 0)
  assert(-1 >> 1 == math.maxinteger and 2.0 & 3 == 2)
  assert(math.floor(3.7) == 3 and math.type(math.floor(3.7)) == 'integer' and math.ceil(-3.7) == -3 and math.floor(-0.0) == 0)
  assert(math.huge > math.maxinteger and math.abs(-5) == 5 and math.max(1, 5, 3) == 5 and math.min(2.5, 1) == 1)
  assert(math.fmod(7, 3) == 1 and math.fmod(-7, 3) == -1 and select(2, math.modf(3.5)) == 0.5 and math.tointeger(3.0) == 3 and math.tointeger(3.5) == nil)
  assert(math.ult(1, -1) and not math.ult(-1, 1) and math.sqrt(16) == 4.0 and math.pi > 3.14)
  for i = 1, 100 do local r = math.random(1, 6); assert(r >= 1 and r <= 6 and math.type(r) == 'integer') end
  local f = math.random(); assert(f >= 0 and f < 1)
  assert(1 < 1.5 and 2 > 1.5 and 'a' < 'b' and 'Z' < 'a' and 'abc' < 'abd' and '' < 'a')
  assert(not (0/0 == 0/0) and 0/0 ~= 0/0)
  local nan = 0/0; local t = {}; assert(not pcall(function() t[nan] = 1 end))
`));

test('lua: strings, escapes, length, concatenation, coercion', lua(`
  assert(#'hello' == 5 and #'' == 0 and #'\\0\\1' == 2)
  assert('\\65\\066\\x43' == 'ABC' and '\\u{48}\\u{49}' == 'HI' and '\\u{20AC}' == '\\xE2\\x82\\xAC' and #'\\u{20AC}' == 3)
  assert('a\\z
         b' == 'ab' and 'tab\\tq\\"' == 'tab' .. '\\t' .. 'q"')
  assert([[
line1
line2]] == 'line1\\nline2' and [==[a]]b]==] == 'a]]b')
  assert(('x'):rep(3) == 'xxx' and ('ab'):rep(3, ',') == 'ab,ab,ab' and ('x'):rep(0) == '')
  assert(('hello'):sub(2, 3) == 'el' and ('hello'):sub(-3) == 'llo' and ('hello'):sub(0) == 'hello' and ('hello'):sub(10) == '')
  assert(('hello'):upper() == 'HELLO' and ('MiXeD'):lower() == 'mixed' and ('abc'):reverse() == 'cba' and ('abc'):len() == 3)
  assert(string.byte('A') == 65 and select('#', string.byte('abc', 1, -1)) == 3 and string.char(72, 105) == 'Hi')
  assert(1 .. '' == '1' and 1.5 .. '' == '1.5' and 2.0 .. '' == '2.0')
  local ok, e = pcall(function() return 'a' .. {} end); assert(not ok and e:find('attempt to concatenate a table value'))
  assert(#'\\xC3\\xA9' == 2)
`));

test('lua: string.format', lua(`
  local f = string.format
  assert(f('%d', 42) == '42' and f('%5d', 42) == '   42' and f('%-5d|', 42) == '42   |' and f('%05d', -42) == '-0042' and f('%+d', 5) == '+5')
  assert(f('%.3f', 3.14159) == '3.142' and f('%10.2f', 1.5) == '      1.50' and f('%e', 12345.678) == '1.234568e+04' and f('%.0f', 2.5) == '2')
  assert(f('%g', 100000) == '100000' and f('%g', 1000000) == '1e+06' and f('%g', 0.0001) == '0.0001' and f('%g', 1.5) == '1.5' and f('%.3g', 3.14159) == '3.14')
  assert(f('%x', 255) == 'ff' and f('%X', 255) == 'FF' and f('%#x', 255) == '0xff' and f('%o', 8) == '10' and f('%x', -1) == 'ffffffffffffffff')
  assert(f('%s and %s', 'a', 1) == 'a and 1' and f('%5s|%-5s|', 'ab', 'cd') == '   ab|cd   |' and f('%.2s', 'abcdef') == 'ab' and f('%s', nil) == 'nil')
  assert(f('%c%c', 72, 105) == 'Hi' and f('%%') == '%' and f('%i', 3.0) == '3')
  assert(f('%q', 'a\\nb"c\\0') == '"a\\\\\\nb\\\\"c\\\\0"' and f('%q', 10) == '10' and f('%q', 0.5) == '0x1p-1' and f('%a', 1.0) == '0x1p+0')
  assert(not pcall(f, '%d', 1.5) and not pcall(f, '%y', 1))
  assert(f('%s', setmetatable({}, {__tostring = function() return 'custom' end})) == 'custom')
`));

test('lua: patterns: find, match, gmatch, gsub', lua(`
  assert(string.find('hello world', 'wor') == 7 and select(2, string.find('hello world', 'wor')) == 9)
  assert(string.find('a.b', '.', 1, true) == 2 and string.find('abc', 'x') == nil and string.find('abc', '') == 1 and string.find('abc', '', 10) == nil)
  assert(string.match('key = value', '(%w+)%s*=%s*(%w+)') == 'key' and select(2, string.match('key = value', '(%w+)%s*=%s*(%w+)')) == 'value')
  assert(string.match('2024-01-15', '(%d+)-(%d+)-(%d+)') == '2024' and string.match('  trim  ', '^%s*(.-)%s*$') == 'trim')
  assert(string.match('hello', '()ll()') == 3 and select(2, string.match('hello', '()ll()')) == 5)
  assert(string.match('[[x]]', '%[(%b[])%]') == '[x]' and string.match('THE (quick) fox', '%f[%a]%a+') == 'THE')
  assert(string.match('abcabc', '(a)(b)c%1%2') == 'a' and string.match('aaa', 'a-') == '' and string.match('aaa', 'a-$') == 'aaa')
  assert(string.match('x = 10', '^(%a+)') == 'x' and string.match('10', '^%a') == nil and string.match('a1b2', '%d') == '1')
  assert(string.match('[hi]', '[%[]') == '[' and string.match('a-b', '[a-c%-]+') == 'a-b' and string.match('xyz', '[^x]+') == 'yz')
  assert(string.match('hello', '.-l') == 'hel' and string.match('hello', '.*l') == 'hell' and string.match('color colour', 'colou?r') == 'color')
  local words = {}; for w in string.gmatch('one two  three', '%a+') do words[#words + 1] = w end
  assert(#words == 3 and words[3] == 'three')
  local kv = {}; for k, v in string.gmatch('a=1, b=2', '(%w+)=(%w+)') do kv[k] = v end
  assert(kv.a == '1' and kv.b == '2')
  assert(select(2, string.gsub('hello world', 'o', '0')) == 2 and string.gsub('hello world', 'o', '0') == 'hell0 w0rld')
  assert(string.gsub('hello', 'l', 'L', 1) == 'heLlo' and string.gsub('abc', '%w', '%0%0') == 'aabbcc' and string.gsub('hello world', '(%w+)', '<%1>') == '<hello> <world>')
  assert(string.gsub('$name is $age', '%$(%w+)', {name = 'Bob', age = 42}) == 'Bob is 42')
  assert(string.gsub('abc', '%w', function(c) return c:upper() .. '.' end) == 'A.B.C.')
  assert(string.gsub('abc', '%w', function(c) if c == 'b' then return false end return 'x' end) == 'xbx')
  assert(string.gsub('hello', '', '-') == '-h-e-l-l-o-' and string.gsub('abc', '^a', 'X') == 'Xbc')
  assert(not pcall(string.find, 'x', '(') and not pcall(string.match, 'x', '%') and not pcall(string.rep))
  assert(not pcall(string.find, string.rep('a', 300000), string.rep('a?', 300000) .. string.rep('a', 300000)))
`));

test('lua: tables, length, constructors, next/pairs/ipairs, table library', lua(`
  local t = {1, 2, 3, n = 'x', [10] = 'ten', ['k' .. 1] = true}
  assert(#t == 3 and t.n == 'x' and t[10] == 'ten' and t.k1 == true and t[4] == nil)
  local function three() return 1, 2, 3 end
  assert(#{three()} == 3 and #{three(), 10} == 2 and #{(three())} == 1)
  local u = {}; u[1] = 'a'; u[2] = 'b'; u[3] = 'c'; u[3] = nil; assert(#u == 2)
  u[1.0] = 'float key'; assert(u[1] == 'float key')
  local count, keys = 0, {}
  for k, v in pairs({a = 1, b = 2, c = 3, 10, 20}) do count = count + 1; keys[#keys + 1] = tostring(k) end
  assert(count == 5)
  local seq = {}; for i, v in ipairs({'a', 'b', nil, 'd'}) do seq[i] = v end; assert(#seq == 2)
  assert(next({}) == nil and next({5}) == 1)
  local d = {a = 1, b = 2, c = 3}; for k in pairs(d) do d[k] = nil end; assert(next(d) == nil)
  local s = {5, 2, 8, 1}; table.sort(s); assert(table.concat(s, ',') == '1,2,5,8')
  table.sort(s, function(a, b) return a > b end); assert(table.concat(s, ',') == '8,5,2,1')
  local names = {'bob', 'Al', 'carl'}; table.sort(names); assert(names[1] == 'Al')
  local q = {}; table.insert(q, 'a'); table.insert(q, 'c'); table.insert(q, 2, 'b'); assert(table.concat(q) == 'abc')
  assert(table.remove(q) == 'c' and table.remove(q, 1) == 'a' and #q == 1 and q[1] == 'b')
  assert(table.remove({}) == nil and not pcall(table.insert, {}, 5, 'x'))
  assert(table.concat({1, 2.5, 'x'}, '-') == '1-2.5-x' and table.concat({}, ',') == '' and table.concat({1, 2, 3}, ',', 2, 3) == '2,3')
  assert(not pcall(table.concat, {{}}))
  local p = table.pack(1, nil, 3); assert(p.n == 3 and p[3] == 3)
  assert(select('#', table.unpack({1, 2, 3})) == 3 and select(2, table.unpack({1, 2, 3}, 2)) == 3)
  local m = table.move({1, 2, 3}, 1, 3, 2); assert(table.concat(m, ',') == '1,1,2,3')
  assert(rawlen({1, 2}) == 2 and rawget({a = 1}, 'a') == 1 and rawequal(t, t) and not rawequal(t, {}))
  local big = {}; for i = 1, 1000 do big[i] = i end; for i = 1, 500 do big[i] = nil end
  local n = 0; for _ in pairs(big) do n = n + 1 end; assert(n == 500)
`));

test('lua: metatables and metamethods', lua(`
  local V = {}
  V.__index = V
  V.__add = function(a, b) return setmetatable({x = a.x + b.x}, V) end
  V.__eq = function(a, b) return a.x == b.x end
  V.__lt = function(a, b) return a.x < b.x end
  V.__le = function(a, b) return a.x <= b.x end
  V.__tostring = function(v) return 'V(' .. v.x .. ')' end
  V.__len = function(v) return v.x end
  V.__call = function(v, y) return v.x + y end
  V.__concat = function(a, b) return 'cat' end
  V.__unm = function(a) return setmetatable({x = -a.x}, V) end
  V.__index = function(t, k) if k == 'double' then return t.x * 2 end return V[k] end
  local function new(x) return setmetatable({x = x}, V) end
  local a, b = new(1), new(2)
  assert((a + b).x == 3 and a == new(1) and a ~= b and a < b and a <= b and not (b < a) and b > a)
  assert(tostring(a) == 'V(1)' and #b == 2 and a(10) == 11 and (a .. 'x') == 'cat' and ('x' .. a) == 'cat' and (-a).x == -1 and a.double == 2)
  local log = {}
  local proxy = setmetatable({}, {__index = function(t, k) return k .. '!' end, __newindex = function(t, k, v) log[#log + 1] = k; rawset(t, k, v) end})
  assert(proxy.foo == 'foo!'); proxy.bar = 1; assert(proxy.bar == 1 and log[1] == 'bar')
  proxy.bar = 2; assert(#log == 1, '__newindex only for missing keys')
  local base = {greet = function(self) return 'hi ' .. self.name end}
  local obj = setmetatable({name = 'ann'}, {__index = base}); assert(obj:greet() == 'hi ann')
  local Class = {}; Class.__index = Class
  function Class.new(n) local self = setmetatable({}, Class); self.n = n; return self end
  function Class:get() return self.n end
  local Sub = setmetatable({}, {__index = Class}); Sub.__index = Sub
  function Sub.new(n) local self = Class.new(n); return setmetatable(self, Sub) end
  function Sub:get() return 'sub' .. Class.get(self) end
  assert(Sub.new(5):get() == 'sub5')
  local prot = setmetatable({}, {__metatable = 'locked'}); assert(getmetatable(prot) == 'locked' and not pcall(setmetatable, prot, {}))
  assert(getmetatable('abc').__index == string)
  local ar = setmetatable({}, {__add = function(a, b) return 42 end}); assert(ar + 1 == 42 and 1 + ar == 42)
  local bit = setmetatable({}, {__band = function() return 'band' end, __shl = function() return 'shl' end, __bnot = function() return 'bnot' end})
  assert((bit & 1) == 'band' and (bit << 1) == 'shl' and (~bit) == 'bnot')
  local closed = {}
  do local x <close> = setmetatable({}, {__close = function(o, e) closed[#closed + 1] = e == nil end}) end
  assert(closed[1] == true)
  pcall(function() local y <close> = setmetatable({}, {__close = function(o, e) closed[#closed + 1] = e end}); error('boom') end)
  assert(tostring(closed[2]):find('boom'))
  local named = setmetatable({}, {__name = 'MyType'}); assert(tostring(named):find('^MyType: '))
  local pairsT = setmetatable({}, {__pairs = function(t) return function(_, k) if not k then return 1, 'one' end end, t, nil end})
  for k, v in pairs(pairsT) do assert(k == 1 and v == 'one') end
`));

test('lua: closures, upvalues, varargs, multiple returns, recursion', lua(`
  local function counter() local n = 0; return function() n = n + 1; return n end end
  local c1, c2 = counter(), counter()
  assert(c1() == 1 and c1() == 2 and c2() == 1)
  local fns = {}; for i = 1, 3 do fns[i] = function() return i end end
  assert(fns[1]() == 1 and fns[3]() == 3, 'fresh loop variable per iteration')
  local w = {}; local j = 1; while j <= 3 do local k = j; w[j] = function() return k end; j = j + 1 end
  assert(w[1]() == 1 and w[3]() == 3)
  local function shared() local x = 0; return function() x = x + 1 return x end, function() return x end end
  local inc, get = shared(); inc(); inc(); assert(get() == 2)
  local function va(...) return select('#', ...), ... end
  assert(va() == 0 and va(nil, nil) == 2 and select(2, va(1, 2)) == 1)
  local function pack2(...) local t = {...}; return #t end; assert(pack2(1, 2, 3) == 3)
  local function mr() return 1, 2, 3 end
  local a, b, c, d = mr(); assert(a == 1 and c == 3 and d == nil)
  local x, y = (mr()); assert(x == 1 and y == nil)
  local t = {mr(), mr()}; assert(#t == 4)
  local function fact(n) if n <= 1 then return 1 end return n * fact(n - 1) end
  assert(fact(20) == 2432902008176640000)
  local function deep(n) if n == 0 then return 0 end return 1 + deep(n - 1) end
  assert(deep(1500) == 1500)
  local swap1, swap2 = 1, 2; swap1, swap2 = swap2, swap1; assert(swap1 == 2 and swap2 == 1)
  local tt = {1, 2}; local i = 1; i, tt[i] = i + 1, 20; assert(i == 2 and tt[1] == 20)
  local s = 0; for i = 10, 1, -2 do s = s + i end; assert(s == 30)
  s = 0; for i = 1, 3 do local i = i * 10; s = s + i end; assert(s == 60)
  s = 0; for x = 1.0, 2.0, 0.5 do s = s + x; assert(math.type(x) == 'float') end; assert(s == 4.5)
  s = 0; for x = 1, 0 do s = s + 1 end; assert(s == 0)
  s = 0; for x = math.maxinteger - 2, math.maxinteger do s = s + 1 end; assert(s == 3)
  assert(not pcall(function() for i = 1, 10, 0 do end end))
  local r = 0; repeat local z = r; r = r + 1 until z >= 3; assert(r == 4)
  local f = load('return 1 + ...'); assert(f(41) == 42)
  local env = {x = 5}; local g = load('return x', 'chunk', 't', env); assert(g() == 5)
  local bad, err = load('return +'); assert(bad == nil and err:find('unexpected symbol'))
  local _ENV = {assert = assert}; y_global = 3; assert(y_global == 3)
`));

test('lua: goto', lua(`
  local out = {}
  for i = 1, 5 do
    if i % 2 == 0 then goto continue end
    out[#out + 1] = i
    ::continue::
  end
  assert(table.concat(out, ',') == '1,3,5')
  local n = 0
  ::again::
  n = n + 1
  if n < 5 then goto again end
  assert(n == 5)
  local found
  for i = 1, 3 do
    for j = 1, 3 do
      if i * j == 6 then found = i .. 'x' .. j; goto done end
    end
  end
  ::done::
  assert(found == '2x3')
  do
    local k = 0
    ::top::
    k = k + 1
    while true do
      if k < 3 then goto top end
      break
    end
    assert(k == 3)
  end
  local fns = {}
  for i = 1, 3 do
    local x = i * 10
    fns[i] = function() return x end
    if i == 2 then goto continue end
    x = x + 1
    ::continue::
  end
  assert(fns[1]() == 11 and fns[2]() == 20 and fns[3]() == 31, 'per-iteration locals in a loop body with a label')
  local r = 0
  repeat
    local stop = r >= 2
    r = r + 1
    if not stop then goto next end
    ::next::
  until stop
  assert(r == 3)
  assert(not load('goto nowhere'), 'no visible label')
  assert(not load('do goto x; local a; ::x:: print(a) end'), 'jumps into the scope of a local')
  assert(load('do goto x; local a ::x:: end'), 'a label at the end of a block is fine')
`));

test('lua: coroutines', lua(`
  local co = coroutine.create(function(a, b)
    assert(coroutine.isyieldable())
    local c = coroutine.yield(a + b)
    local d, e = coroutine.yield(c * 2)
    return d + e
  end)
  assert(coroutine.status(co) == 'suspended')
  local ok, v = coroutine.resume(co, 1, 2); assert(ok and v == 3)
  ok, v = coroutine.resume(co, 10); assert(ok and v == 20)
  ok, v = coroutine.resume(co, 3, 4); assert(ok and v == 7 and coroutine.status(co) == 'dead')
  ok, v = coroutine.resume(co); assert(not ok and v == 'cannot resume dead coroutine')
  local gen = coroutine.wrap(function() for i = 1, 3 do coroutine.yield(i) end end)
  assert(gen() == 1 and gen() == 2 and gen() == 3)
  local function range(n) return coroutine.wrap(function() for i = 1, n do coroutine.yield(i) end end) end
  local s = 0; for i in range(4) do s = s + i end; assert(s == 10)
  local bad = coroutine.create(function() error('inside') end)
  ok, v = coroutine.resume(bad); assert(not ok and v:find('inside'))
  local nested = coroutine.wrap(function()
    local inner = coroutine.wrap(function() coroutine.yield('in1'); coroutine.yield('in2') end)
    coroutine.yield(inner()); coroutine.yield(inner()); coroutine.yield('out')
  end)
  assert(nested() == 'in1' and nested() == 'in2' and nested() == 'out')
  local main, ismain = coroutine.running(); assert(ismain)
  local me; local c2 = coroutine.create(function() me = coroutine.running(); assert(coroutine.status(me) == 'running') end)
  coroutine.resume(c2); assert(me == c2)
  assert(not coroutine.isyieldable() and not pcall(coroutine.yield, 1))
  local yp = coroutine.create(function() local ok2, r = pcall(function() return coroutine.yield('from pcall') + 1 end); coroutine.yield(ok2, r) end)
  assert(select(2, coroutine.resume(yp)) == 'from pcall')
  local _, a1, a2 = coroutine.resume(yp, 41); assert(a1 == true and a2 == 42, 'yield across pcall')
  local cl = coroutine.create(function() coroutine.yield() end); coroutine.resume(cl); assert(coroutine.close(cl) and coroutine.status(cl) == 'dead')
  local w2 = coroutine.wrap(function() error('wrapped') end); local okw, ew = pcall(w2); assert(not okw and ew:find('wrapped'))
`));

test('lua: errors, pcall, xpcall, error levels, positions and tracebacks', () => {
  const { r } = run(`
    local results = {}
    local ok, e = pcall(error, 'plain'); results[1] = e
    ok, e = pcall(function() error('with pos') end); results[2] = e
    ok, e = pcall(function() error('no pos', 0) end); results[3] = e
    local function lib() error('caller pos', 2) end
    ok, e = pcall(function()
      lib()   -- line 8
    end); results[4] = e
    ok, e = pcall(function() error({code = 7}) end); results[5] = e.code
    ok, e = pcall(function() local t = nil; return t.x end); results[6] = e
    ok, e = pcall(function() return undefinedfn() end); results[7] = e
    ok, e = pcall(function() return 1 + {} end); results[8] = e
    ok, e = pcall(function() return #5 end); results[9] = e
    ok, e = pcall(function() return {} < {} end); results[10] = e
    local okx, h = xpcall(function() error('x') end, function(m) return 'handled: ' .. m end); results[11] = h
    local okt, tb = xpcall(function() local function inner() error('deep') end inner() end, debug.traceback); results[12] = tb
    ok, e = pcall(assert, false); results[13] = e
    ok, e = pcall(assert, nil, 'custom msg'); results[14] = e
    ok, e = pcall(string.rep); results[15] = e
    ok, e = pcall(function() local a = {} ; a.b.c = 1 end); results[16] = e
    ok, e = pcall(function() local function f() return f() + 1 end return f() end); results[17] = e
    return results
  `, { name: '@res/errors.lua' });
  const v = toJS(r[0]);
  assert.equal(v[0], 'plain');
  assert.equal(v[1], 'res/errors.lua:4: with pos');
  assert.equal(v[2], 'no pos');
  assert.equal(v[3], 'res/errors.lua:8: caller pos');
  assert.equal(v[4], 7);
  assert.equal(v[5], "res/errors.lua:11: attempt to index a nil value (local 't')");
  assert.equal(v[6], "res/errors.lua:12: attempt to call a nil value (global 'undefinedfn')");
  assert.equal(v[7], 'res/errors.lua:13: attempt to perform arithmetic on a table value');
  assert.equal(v[8], 'res/errors.lua:14: attempt to get length of a number value');
  assert.equal(v[9], 'res/errors.lua:15: attempt to compare two table values');
  assert.equal(v[10], 'handled: res/errors.lua:16: x');
  assert.match(v[11], /^res\/errors\.lua:17: deep\nstack traceback:\n\tres\/errors\.lua:17: in local 'inner'/);
  assert.equal(v[12], 'assertion failed!');
  assert.equal(v[13], 'custom msg');
  assert.equal(v[14], "bad argument #1 to 'rep' (string expected, got no value)");
  assert.equal(v[15], "res/errors.lua:21: attempt to index a nil value (field 'b')");
  assert.match(v[16], /stack overflow/);
  // An uncaught error carries the Lua frames it passed through.
  const L = new LuaState({ print: () => {} });
  const f = L.load('local function a() error("top") end\nlocal function b() a() end\nb()', '@res/trace.lua');
  assert.throws(() => L.call(f, []), (e) => e instanceof LuaError && /res\/trace\.lua:1: top/.test(e.value)
    && /res\/trace\.lua:1: in local 'a'\n\tres\/trace\.lua:2: in local 'b'\n\tres\/trace\.lua:3: in main chunk/.test(describeLuaError(e)));
  // Syntax errors name the chunk and line.
  assert.throws(() => L.load('x = = 1', '@res/bad.lua'), (e) => e.value === "res/bad.lua:1: unexpected symbol near '='");
  assert.throws(() => L.load('if x then', '@res/bad.lua'), /res\/bad\.lua:1: 'end' expected near '<eof>'/);
  assert.throws(() => L.load('local x <const> = 1; x = 2'), /attempt to assign to const variable 'x'/);
  assert.equal(luaError('error("top level")'), 'test:1: top level');
});

test('lua: utf8 and os', lua(`
  assert(utf8.char(72, 228, 8364) == 'H\\xC3\\xA4\\xE2\\x82\\xAC' and utf8.len('H\\xC3\\xA4\\xE2\\x82\\xAC') == 3)
  assert(utf8.codepoint('\\xE2\\x82\\xAC') == 8364 and utf8.len('\\xFF') == nil and utf8.offset('a\\xC3\\xA4b', 3) == 4)
  local cps = {}; for p, c in utf8.codes('a\\xC3\\xA4') do cps[#cps + 1] = p .. ':' .. c end; assert(table.concat(cps, ' ') == '1:97 2:228')
  assert(('\\xC3\\xA4'):match(utf8.charpattern) == '\\xC3\\xA4')
  assert(math.type(os.time()) == 'integer' and os.time() > 1700000000 and type(os.clock()) == 'number')
  assert(os.date('!%Y-%m-%d %H:%M:%S', 0) == '1970-01-01 00:00:00' and os.date('!*t', 86400).day == 2)
  assert(os.time({year = 2020, month = 1, day = 1, hour = 0}) == os.time({year = 2019, month = 13, day = 1, hour = 0}))
  assert(io == nil and require == nil and dofile == nil and loadfile == nil and os.execute == nil and os.getenv == nil and debug.getinfo == nil)
`));

test('lua: budget: a runaway loop is stopped by the deadline, pcall cannot catch it', () => {
  const L = new LuaState({ print: () => {} });
  for (const src of ['while true do end', 'pcall(function() while true do end end)', 'local co = coroutine.wrap(function() repeat until false end) co()', 'local function f() return f() end while true do pcall(f) end']) {
    const f = L.load(src);
    const t0 = Date.now();
    assert.throws(() => withDeadline(100, () => L.call(f, [])), (e) => e instanceof LuaHang && e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT', src);
    assert.ok(Date.now() - t0 < 2000, src);
  }
  // Nested deadlines: the inner call can't outlive the outer one.
  const g = L.load('local n = 0 while true do n = n + 1 end');
  const t0 = Date.now();
  assert.throws(() => withDeadline(80, () => withDeadline(10_000, () => L.call(g, []))), LuaHang);
  assert.ok(Date.now() - t0 < 2000);
});

test('lua: values to and from JS', () => {
  const L = new LuaState({ print: () => {} });
  const t = fromJS({ a: 1, list: [1, 2, { b: 'x' }], f: 1.5, s: 'hé', n: null }, L);
  const back = toJS(t, L);
  assert.deepEqual(back, { a: 1, list: [1, 2, { b: 'x' }], f: 1.5, s: 'hé' });
  const f = L.call(L.load('return function(a, b) return a .. "-" .. #b end'), [])[0];
  assert.equal(toJS(f, L)('é', 'xyz'), 'é-3', 'UTF-8 text survives the byte strings');
  const jsFn = fromJS((a, b) => a + b, L);
  L.G.set('add', jsFn);
  assert.equal(L.call(L.load('return add(2, 3)'), [])[0], 5);
});
