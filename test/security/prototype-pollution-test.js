'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const soap = require('../..');
const { createNullObject, merge, wsdlCacheSingleton } = require('../../lib/utils');

describe('prototype pollution protections', () => {
  it('merges reserved property names without changing Object.prototype', () => {
    const source = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"pollutedByConstructor":true}}}');

    const result = merge({}, source);

    assert.strictEqual(Object.prototype.polluted, undefined);
    assert.strictEqual(Object.prototype.pollutedByConstructor, undefined);
    assert.strictEqual(Object.hasOwn(result, '__proto__'), true);
    assert.deepStrictEqual(result.__proto__, { polluted: true });
    assert.strictEqual(Object.getPrototypeOf(result), Object.prototype);
  });

  it('parses reserved XML element names as own data properties', async () => {
    const wsdl = path.join(__dirname, '..', 'wsdl', 'multiref-proto.wsdl');
    const client = await soap.createClientAsync(wsdl);
    const xml = '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">' + '<soap:Body><Ping><__proto__>safe</__proto__><constructor>also-safe</constructor></Ping></soap:Body>' + '</soap:Envelope>';

    const parsed = client.wsdl.xmlToObject(xml);

    assert.strictEqual(Object.hasOwn(parsed.Body.Ping, '__proto__'), true);
    assert.strictEqual(Object.hasOwn(parsed.Body.Ping, 'constructor'), true);
    assert.strictEqual(parsed.Body.Ping.__proto__, 'safe');
    assert.strictEqual(parsed.Body.Ping.constructor, 'also-safe');
    assert.strictEqual(Object.getPrototypeOf(parsed.Body.Ping), Object.prototype);
    assert.strictEqual(Object.prototype.safe, undefined);
  });

  it('returns a fault instead of exposing a stack for a reserved operation name', async () => {
    const wsdl = path.join(__dirname, '..', 'wsdl', 'multiref-proto.wsdl');
    const client = await soap.createClientAsync(wsdl);
    const xml = '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">' + '<soap:Body><constructor /></soap:Body>' + '</soap:Envelope>';

    assert.throws(
      () => client.wsdl.xmlToObject(xml),
      (error) => error.Fault && error.Fault.faultstring === 'Invalid SOAP operation' && !('stack' in error),
    );
  });

  it('keeps reserved client method names on the client as own properties', async () => {
    const wsdl = fs.readFileSync(path.join(__dirname, '..', 'wsdl', 'multiref-proto.wsdl'), 'utf8').replaceAll('name="Ping"', 'name="__proto__"');
    const client = await soap.createClientAsync(wsdl);

    assert.strictEqual(Object.hasOwn(client, '__proto__'), true);
    assert.strictEqual(typeof client.__proto__, 'function');
    assert.strictEqual(Object.getPrototypeOf(client).constructor.name, 'Client');
  });

  it('copies reserved HTTP option names without changing request prototypes', () => {
    const httpClient = new soap.HttpClient();
    const headers = JSON.parse('{"__proto__":"safe-header","constructor":"safe-constructor"}');
    const options = JSON.parse('{"__proto__":{"requestPollution":true},"constructor":"safe-option"}');

    const request = httpClient.buildRequest('http://localhost/service', 'body', headers, options);

    assert.strictEqual(Object.hasOwn(request, '__proto__'), true);
    assert.strictEqual(Object.hasOwn(request.headers, '__proto__'), true);
    assert.strictEqual(request.__proto__.requestPollution, true);
    assert.strictEqual(request.headers.__proto__, 'safe-header');
    assert.strictEqual(Object.getPrototypeOf(request), Object.prototype);
    assert.strictEqual(Object.prototype.requestPollution, undefined);
  });

  it('stores reserved cache keys without exposing inherited entries', () => {
    wsdlCacheSingleton.clear();
    wsdlCacheSingleton.set('__proto__', { cached: true });

    assert.strictEqual(wsdlCacheSingleton.has('__proto__'), true);
    assert.deepStrictEqual(wsdlCacheSingleton.get('__proto__'), { cached: true });
    assert.strictEqual(Object.prototype.cached, undefined);
    wsdlCacheSingleton.clear();
  });

  it('creates prototype-free maps that stay out of V8 dictionary mode', () => {
    require('v8').setFlagsFromString('--allow-natives-syntax');
    const hasFastProperties = new Function('o', 'return %HasFastProperties(o)');

    const map = createNullObject();
    map.tns = 'urn:example';

    assert.strictEqual(Object.getPrototypeOf(map), null);
    assert.strictEqual(map.constructor, undefined);
    assert.strictEqual(hasFastProperties(map), true);
    assert.strictEqual(hasFastProperties(Object.create(null)), false);
  });
});
