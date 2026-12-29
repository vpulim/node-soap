'use strict';

var fs = require('fs'),
  path = require('path'),
  http = require('http'),
  soap = require('..'),
  WSDL = require('../lib/wsdl').WSDL,
  assert = require('assert'),
  sinon = require('sinon'),
  elements = require('../lib/wsdl/elements');

describe('WSDL Parser (strict)', () => {
  const baseUrl = 'http://localhost:80';

  fs.readdirSync(__dirname + '/wsdl/strict').forEach(function (file) {
    if (!/.wsdl$/.exec(file)) return;
    it('should parse and describe ' + file, (done) => {
      soap.createClient(__dirname + '/wsdl/strict/' + file, { strict: true }, function (err, client) {
        assert.ifError(err);
        client.describe();
        done();
      });
    });
  });

  it('should catch parse error', (done) => {
    soap.createClient(__dirname + '/wsdl/bad.txt', { strict: true }, function (err) {
      assert.notEqual(err, null);
      done();
    });
  });

  it('should preserve an empty envelope in synchronous and streaming XML parsing', async () => {
    const client = await soap.createClientAsync(__dirname + '/wsdl/default_namespace.wsdl');
    const xml = '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"/>';
    assert.deepStrictEqual(client.wsdl.xmlToObject(xml), { Envelope: null });

    const input = require('stream').Readable.from([xml]);
    const parsed = await new Promise((resolve, reject) => {
      client.wsdl.xmlToObject(input, (err, result) => (err ? reject(err) : resolve(result)));
    });
    assert.deepStrictEqual(parsed, { Envelope: null });
  });

  it('should scope XSI namespace declarations to their elements', async () => {
    const client = await soap.createClientAsync(__dirname + '/wsdl/default_namespace.wsdl');
    const typeLookups = [];
    client.wsdl.findSchemaObject = (namespace, name) => {
      typeLookups.push([namespace, name]);
      return null;
    };
    const xsi = 'http://www.w3.org/2001/XMLSchema-instance';
    const xml =
      `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Header>` +
      `<Scoped xmlns:xsi="${xsi}" xmlns:t="urn:types"><Typed xsi:type="t:Accepted">value</Typed></Scoped>` +
      `<Rebound xmlns:xsi="urn:not-xsi" xsi:type="t:Rebound">value</Rebound>` +
      `<Outside xsi:type="t:Outside" xsi:nil="true">kept</Outside>` +
      `</soap:Header></soap:Envelope>`;

    const parsed = client.wsdl.xmlToObject(xml);

    assert.deepStrictEqual(typeLookups, [['urn:types', 'Accepted']]);
    assert.strictEqual(parsed.Header.Outside.$value, 'kept');
  });

  it('should not scan all XSI prefixes for every XML element', async function () {
    this.timeout(20000);
    const client = await soap.createClientAsync(__dirname + '/wsdl/default_namespace.wsdl');
    const xsi = 'http://www.w3.org/2001/XMLSchema-instance';
    const prefixCount = 5000;
    const elementCount = 50000;
    let namespaces = '';
    for (let index = 0; index < prefixCount; index++) {
      namespaces += ` xmlns:p${index.toString(36)}="${xsi}"`;
    }
    const xml = `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">` + `<soap:Header><Declaration${namespaces}/>${'<item/>'.repeat(elementCount)}</soap:Header>` + `</soap:Envelope>`;

    const start = process.hrtime.bigint();
    const parsed = client.wsdl.xmlToObject(xml);
    const duration = Number(process.hrtime.bigint() - start) / 1e6;

    assert.ok(parsed.Header.item.length === elementCount);
    assert.ok(duration < 5000, `parsing took ${duration.toFixed(0)}ms`);
  });

  it('should keep all the text of an element with attributes when sax emits it in several pieces', async () => {
    const client = await soap.createClientAsync(__dirname + '/wsdl/default_namespace.wsdl');
    const text = 'x'.repeat(200 * 1024);
    const xml = `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Header><Data id="1">${text}</Data></soap:Header></soap:Envelope>`;
    const chunks = xml.match(/[^]{1,16384}/g);

    const parsed = await new Promise((resolve, reject) => {
      client.wsdl.xmlToObject(require('stream').Readable.from(chunks), (err, result) => (err ? reject(err) : resolve(result)));
    });
    assert.deepStrictEqual(parsed.Header.Data.attributes, { id: '1' });
    assert.strictEqual(parsed.Header.Data.$value.length, text.length);
    assert.strictEqual(parsed.Header.Data.$value, text);
  });

  it('should catch incorrect wsdl', (done) => {
    soap.createClient(__dirname + '/wsdl/bad2.txt', { strict: true }, function (err) {
      assert.notEqual(err, null);
      done();
    });
  });

  it('should not give error as string', (done) => {
    soap.createClient(__dirname + '/wsdl/bad.txt', function (err) {
      assert.notEqual(typeof err, 'string');
      done();
    });
  });

  it('should parse external wsdl', (done) => {
    soap.createClient(__dirname + '/wsdl/wsdlImport/main.wsdl', { strict: true }, function (err, client) {
      assert.ifError(err);
      assert.deepEqual(Object.keys(client.wsdl.definitions.schemas), ['http://example.com/', 'http://schemas.microsoft.com/2003/10/Serialization/Arrays']);
      assert.equal(typeof client.getLatestVersion, 'function');
      done();
    });
  });

  it('should support the overrideImportLocation option', (done) => {
    const options = {
      strict: true,
      wsdl_options: {
        overrideImportLocation: (location) => {
          return location.replace('sub.wsdl', 'overridden.wsdl');
        },
      },
      disableCache: true,
    };

    soap.createClient(__dirname + '/wsdl/wsdlImport/main.wsdl', options, function (err, client) {
      assert.ifError(err);
      assert.deepEqual(Object.keys(client.wsdl.definitions.schemas), ['http://example.com/', 'http://schemas.microsoft.com/2003/10/Serialization/Arrays']);
      assert.equal(typeof client.getLatestVersionOverridden, 'function');
      done();
    });
  });

  it('should catch error on overrideImportLocation option', (done) => {
    const options = {
      strict: true,
      wsdl_options: {
        overrideImportLocation: (location, parent, include, options) => {
          assert.equal(path.resolve(location), path.resolve(__dirname + '/wsdl/wsdlImport/sub.wsdl'));
          assert.equal(parent, __dirname + '/wsdl/wsdlImport/main.wsdl');
          assert.equal(include, 'sub.wsdl');
          assert.notEqual(options, null);
          throw new Error(`user error`);
        },
      },
      disableCache: true,
    };

    soap.createClient(__dirname + '/wsdl/wsdlImport/main.wsdl', options, function (err, client) {
      assert.notEqual(err, null);
      assert.equal(err.message, 'user error');
      done();
    });
  });

  it('should pass each relative WSDL redirect target to overrideImportLocation and continue loading', (done) => {
    const subWsdl = fs.readFileSync(__dirname + '/wsdl/wsdlImport/sub.wsdl', 'utf8');
    const xsd = fs.readFileSync(__dirname + '/wsdl/wsdlImport/xsd.xsd', 'utf8');
    const redirectLocations = [];
    const requestedLocations = [];
    const server = http.createServer((req, res) => {
      requestedLocations.push(`redirect-server:${req.url}`);
      if (req.url === '/imports/start.wsdl') {
        res.writeHead(302, { Location: '../redirected/sub.wsdl' });
        return res.end();
      }
      res.writeHead(404);
      res.end();
    });
    const rewrittenServer = http.createServer((req, res) => {
      requestedLocations.push(`rewritten-server:${req.url}`);
      if (req.url === '/rewritten/sub.wsdl') {
        return res.end(subWsdl);
      }
      if (req.url === '/rewritten/xsd.xsd') {
        return res.end(xsd);
      }
      res.writeHead(404);
      res.end();
    });

    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const baseUrl = `http://127.0.0.1:${address.port}`;
      rewrittenServer.listen(0, '127.0.0.1', () => {
        const rewrittenAddress = rewrittenServer.address();
        const rewrittenBaseUrl = `http://127.0.0.1:${rewrittenAddress.port}`;
        const originalImport = path.resolve(__dirname + '/wsdl/wsdlImport/sub.wsdl');
        const options = {
          disableCache: true,
          wsdl_options: {
            overrideImportLocation: (location, parent, include) => {
              if (include === 'sub.wsdl' && parent.endsWith('main.wsdl')) {
                redirectLocations.push(location);
                return `${baseUrl}/imports/start.wsdl`;
              }
              if (include === '../redirected/sub.wsdl') {
                redirectLocations.push(location);
                return `${rewrittenBaseUrl}/rewritten/sub.wsdl`;
              }
              if (include === './xsd.xsd') {
                return `${rewrittenBaseUrl}/rewritten/xsd.xsd`;
              }
              return location;
            },
          },
        };

        soap.createClient(__dirname + '/wsdl/wsdlImport/main.wsdl', options, (err, client) => {
          rewrittenServer.close(() => {
            server.close(() => {
              assert.ifError(err);
              assert.equal(client.getLatestVersion instanceof Function, true);
              assert.deepEqual(redirectLocations, [originalImport, `${baseUrl}/redirected/sub.wsdl`]);
              assert.deepEqual(requestedLocations, ['redirect-server:/imports/start.wsdl', 'rewritten-server:/rewritten/sub.wsdl', 'rewritten-server:/rewritten/xsd.xsd']);
              done();
            });
          });
        });
      });
    });
  });

  it('should continue following relative WSDL redirects without overrideImportLocation', (done) => {
    const mainWsdl = fs.readFileSync(__dirname + '/wsdl/wsdlImport/main.wsdl', 'utf8');
    const subWsdl = fs.readFileSync(__dirname + '/wsdl/wsdlImport/sub.wsdl', 'utf8');
    const xsd = fs.readFileSync(__dirname + '/wsdl/wsdlImport/xsd.xsd', 'utf8');
    const requestedUrls = [];
    const server = http.createServer((req, res) => {
      requestedUrls.push(req.url);
      if (req.url === '/main.wsdl') {
        return res.end(mainWsdl);
      }
      if (req.url === '/sub.wsdl') {
        res.writeHead(302, { Location: 'types/sub.wsdl' });
        return res.end();
      }
      if (req.url === '/types/sub.wsdl') {
        return res.end(subWsdl);
      }
      if (req.url === '/xsd.xsd') {
        return res.end(xsd);
      }
      res.writeHead(404);
      res.end();
    });

    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const wsdlUrl = `http://127.0.0.1:${address.port}/main.wsdl`;
      const options = { disableCache: true };

      soap.createClient(wsdlUrl, options, (err, client) => {
        server.close(() => {
          assert.ifError(err);
          assert.equal(client.getLatestVersion instanceof Function, true);
          assert.deepEqual(requestedUrls, ['/main.wsdl', '/sub.wsdl', '/types/sub.wsdl', '/xsd.xsd']);
          done();
        });
      });
    });
  });

  it('should stop before requesting a WSDL redirect rejected by overrideImportLocation', (done) => {
    let redirectedRequestMade = false;
    const server = http.createServer((req, res) => {
      if (req.url === '/imports/start.wsdl') {
        res.writeHead(302, { Location: '/internal/sub.wsdl' });
        return res.end();
      }
      redirectedRequestMade = true;
      res.end('should not be requested');
    });

    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const options = {
        disableCache: true,
        wsdl_options: {
          overrideImportLocation: (location, parent, include) => {
            if (include === 'sub.wsdl' && parent.endsWith('main.wsdl')) {
              return `${baseUrl}/imports/start.wsdl`;
            }
            if (location === `${baseUrl}/internal/sub.wsdl`) {
              throw new Error('redirect rejected');
            }
            return location;
          },
        },
      };

      soap.createClient(__dirname + '/wsdl/wsdlImport/main.wsdl', options, (err) => {
        server.close(() => {
          assert.match(err.message, /redirect rejected/);
          assert.equal(redirectedRequestMade, false);
          done();
        });
      });
    });
  });

  describe('redirects of the root WSDL', () => {
    const mainWsdl = fs.readFileSync(__dirname + '/wsdl/wsdlImport/main.wsdl', 'utf8');
    const subWsdl = fs.readFileSync(__dirname + '/wsdl/wsdlImport/sub.wsdl', 'utf8');
    const xsd = fs.readFileSync(__dirname + '/wsdl/wsdlImport/xsd.xsd', 'utf8');
    let server, baseUrl, requestedUrls;

    beforeEach((done) => {
      requestedUrls = [];
      server = http.createServer((req, res) => {
        requestedUrls.push(req.url);
        const redirects = { '/start.wsdl': 'next.wsdl', '/next.wsdl': '/internal/main.wsdl' };
        const files = { '/internal/main.wsdl': mainWsdl, '/sub.wsdl': subWsdl, '/xsd.xsd': xsd };
        if (redirects[req.url]) {
          res.writeHead(302, { Location: redirects[req.url] });
          return res.end();
        }
        res.writeHead(files[req.url] ? 200 : 404);
        res.end(files[req.url]);
      });
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        done();
      });
    });

    afterEach((done) => {
      server.close(done);
    });

    it('should stop before requesting a redirect rejected by overrideImportLocation', (done) => {
      const wsdl_options = {
        overrideImportLocation: (location) => {
          if (location.includes('/internal/')) {
            throw new Error('redirect rejected');
          }
          return location;
        },
      };

      soap.createClient(`${baseUrl}/start.wsdl`, { disableCache: true, wsdl_options }, (err) => {
        assert.match(err.message, /redirect rejected/);
        assert.deepEqual(requestedUrls, ['/start.wsdl', '/next.wsdl']);
        done();
      });
    });

    it('should follow redirects without using the returned location', (done) => {
      const calls = [];
      const redirected = [];
      const wsdl_options = {
        beforeRedirect: (redirectOptions) => redirected.push(redirectOptions.path),
        overrideImportLocation: (location, parent, include) => {
          calls.push([location, parent, include]);
          return include === './xsd.xsd' ? `${baseUrl}/xsd.xsd` : `${baseUrl}/sub.wsdl`;
        },
      };

      soap.createClient(`${baseUrl}/start.wsdl`, { disableCache: true, wsdl_options }, (err, client) => {
        assert.ifError(err);
        assert.equal(client.getLatestVersion instanceof Function, true);
        assert.deepEqual(requestedUrls, ['/start.wsdl', '/next.wsdl', '/internal/main.wsdl', '/sub.wsdl', '/xsd.xsd']);
        assert.deepEqual(calls.slice(0, 2), [
          [`${baseUrl}/next.wsdl`, `${baseUrl}/start.wsdl`, 'next.wsdl'],
          [`${baseUrl}/internal/main.wsdl`, `${baseUrl}/next.wsdl`, '/internal/main.wsdl'],
        ]);
        assert.equal(calls.length, 4);
        assert.deepEqual(redirected, ['/next.wsdl', '/internal/main.wsdl']);
        done();
      });
    });
  });

  it('should get the parent namespace when parent namespace is empty string', (done) => {
    soap.createClient(
      __dirname + '/wsdl/marketo.wsdl',
      { strict: true },
      function (err, client) {
        assert.ifError(err);
        client.getLeadChanges(
          {
            batchSize: 1,
            startPosition: { activityCreatedAt: '2014-04-14T22:03:48.587Z' },
            activityNameFilter: { stringItem: ['Send Email'] },
          },
          function () {
            done();
          },
        );
      },
      baseUrl,
    );
  });

  it('should describe extended elements in correct order', (done) => {
    var expected = '{"DummyService":{"DummyPortType":{"Dummy":{"input":{"DummyRequest":{"DummyField1":"xs:string","DummyField2":"xs:string"},"ExtendedDummyField":"xs:string"},"output":{"DummyResult":"c:DummyResult"}}}}}';
    soap.createClient(__dirname + '/wsdl/extended_element.wsdl', function (err, client) {
      assert.ifError(err);
      assert.equal(JSON.stringify(client.describe()), expected);
      done();
    });
  });

  it('should handle element ref', (done) => {
    var expectedMsg =
      '<ns1:fooRq xmlns:ns1="http://example.com/bar/xsd"' +
      ' xmlns="http://example.com/bar/xsd"><bar1:paymentRq' +
      ' xmlns:bar1="http://example.com/bar1/xsd">' +
      '<bar1:bankSvcRq>' +
      '<bar1:requestUID>001</bar1:requestUID></bar1:bankSvcRq>' +
      '</bar1:paymentRq></ns1:fooRq>';
    soap.createClient(__dirname + '/wsdl/elementref/foo.wsdl', { strict: true }, function (err, client) {
      assert.ifError(err);
      client.fooOp({ paymentRq: { bankSvcRq: { requestUID: '001' } } }, function (err, result) {
        assert.equal(client.lastMessage, expectedMsg);
        done();
      });
    });
  });

  it('should handle type ref', (done) => {
    var expectedMsg = require('./wsdl/typeref/request.xml.js');
    var reqJson = require('./wsdl/typeref/request.json');
    soap.createClient(__dirname + '/wsdl/typeref/order.wsdl', { strict: true }, function (err, client) {
      assert.ifError(err);
      client.order(reqJson, function (err, result) {
        try {
          assert.equal(client.lastMessage, expectedMsg);
        } catch (e) {
          done(e);
          throw e;
        }
        done();
      });
    });
  });

  it('should handle extension base', (done) => {
    var expectedMsg = '<bar:Shipper xmlns:bar="http://example.com/bar/xsd"' + ' xmlns="http://example.com/bar/xsd"><bar:Name>' + '<bar1:name1 xmlns:bar1="http://example.com/bar1/xsd">ABC</bar1:name1></bar:Name>' + '</bar:Shipper>';
    soap.createClient(__dirname + '/wsdl/extensionBase/foo.wsdl', { strict: true }, function (err, client) {
      assert.ifError(err);
      client.fooOp({ Name: { name1: 'ABC' } }, function (err, result) {
        assert.equal(client.lastMessage, expectedMsg);
        done();
      });
    });
  });

  it('should parse POJO into xml without making unnecessary recursion', (done) => {
    var expectedMsg = require('./wsdl/perf/request.xml.js');
    var reqJson = require('./wsdl/perf/request.json');
    var spy = sinon.spy(WSDL.prototype, 'findChildSchemaObject');

    soap.createClient(__dirname + '/wsdl/perf/order.wsdl', { strict: true }, function (err, client) {
      var i, spyCall;

      assert.ifError(err);
      client.order(reqJson, function (err, result) {
        assert.equal(client.lastMessage, expectedMsg);

        // since the reqJson does not use the element named "thing", then findChildSchemaObject should never get to the type named RabbitHole
        // see perf/ns1.xsd
        // this tests the fix for the performance problem where we too many calls to findChildSchemaObject
        // https://github.com/CumberlandGroup/node-ews/issues/58
        assert.ok(spy.callCount);
        for (i = 0; i < spy.callCount; i++) {
          spyCall = spy.getCall(i);
          if (spyCall.args[0]) {
            assert.notEqual(spyCall.args[0].$type, 'RabbitHole');
          }
        }

        spy.restore();
        done();
      });
    });
  });

  it('should get empty namespace prefix', (done) => {
    var expectedMsg =
      '<ns1:fooRq xmlns:ns1="http://example.com/bar/xsd"' +
      ' xmlns="http://example.com/bar/xsd"><bar1:paymentRq' +
      ' xmlns:bar1="http://example.com/bar1/xsd">' +
      '<bar1:bankSvcRq>' +
      '<requestUID>001</requestUID></bar1:bankSvcRq>' +
      '</bar1:paymentRq></ns1:fooRq>';
    // var expectedMsg = 'gg';

    soap.createClient(__dirname + '/wsdl/elementref/foo.wsdl', { strict: true }, function (err, client) {
      assert.ifError(err);
      client.fooOp({ paymentRq: { bankSvcRq: { ':requestUID': '001' } } }, function (err, result) {
        assert.equal(client.lastMessage, expectedMsg);
        done();
      });
    });
  });

  it('should merge schema with attributes', (done) => {
    var expectedMsg = '<peatdef:AskPeat xmlns:peatdef="urn:peat.def" xmlns="urn:peat.def">' + '<peatdef:Question>How are you?</peatdef:Question>' + '</peatdef:AskPeat>';

    soap.createClient(__dirname + '/wsdl/mergeWithAttributes/main.wsdl', {}, function (err, client) {
      assert.ok(!err);
      client.AskPeat({ Question: 'How are you?' }, function (err, result) {
        assert.equal(client.lastMessage, expectedMsg);
        done();
      });
    });
  });
});

describe('WSDL Parser (non-strict)', () => {
  fs.readdirSync(__dirname + '/wsdl').forEach(function (file) {
    if (!/.wsdl$/.exec(file)) return;
    it('should parse and describe ' + file, (done) => {
      soap.createClient(__dirname + '/wsdl/' + file, function (err, client) {
        if (err && err.message === 'Root element of WSDL was <html>. This is likely an authentication issue.') {
          console.log(err);
          done();
        } else {
          assert.ifError(err);
          client.describe();
          done();
        }
      });
    });
  });

  it('should not parse connection error', (done) => {
    soap.createClient(__dirname + '/wsdl/connection/econnrefused.wsdl', function (err, client) {
      assert.ok(/EADDRNOTAVAIL|ECONNREFUSED/.test(err.code), err);
      done();
    });
  });

  it('should catch parse error', (done) => {
    soap.createClient(__dirname + '/wsdl/bad.txt', function (err) {
      assert.notEqual(err, null);
      done();
    });
  });

  it('should not give error as string', (done) => {
    soap.createClient(__dirname + '/wsdl/bad.txt', function (err) {
      assert.notEqual(typeof err, 'string');
      done();
    });
  });

  it('should load same namespace from included xsd', (done) => {
    var expected = '{"DummyService":{"DummyPortType":{"Dummy":{"input":{"ID":"IdType|xs:string|pattern","Name":"NameType|xs:string|minLength,maxLength"},"output":{"Result":"dummy:DummyList"}}}}}';
    soap.createClient(__dirname + '/wsdl/xsdinclude/xsd_include.wsdl', function (err, client) {
      assert.ifError(err);
      assert.equal(JSON.stringify(client.describe()), expected);
      done();
    });
  });

  it('should load same namespace from included xsd with inline xmlns ', (done) => {
    var expected = '{"DummyService":{"DummyPortType":{"Dummy":{"input":{"ID":"IdType|xs:string|pattern","Name":"NameType|xs:string|minLength,maxLength"},"output":{"Result":"dummy:DummyList"}}}}}';
    soap.createClient(__dirname + '/wsdl/xsdinclude/xsd_include_inline_xmlns.wsdl', function (err, client) {
      assert.ifError(err);
      assert.equal(JSON.stringify(client.describe()), expected);
      done();
    });
  });

  it('should all attributes to root elements', (done) => {
    var expectedMsg =
      '<ns1:fooRq xmlns:ns1="http://example.com/bar/xsd"' +
      ' xmlns="http://example.com/bar/xsd"><bar1:paymentRq bar1:test="attr"' +
      ' xmlns:bar1="http://example.com/bar1/xsd">' +
      '<bar1:bankSvcRq>' +
      '<requestUID>001</requestUID></bar1:bankSvcRq>' +
      '</bar1:paymentRq></ns1:fooRq>';
    // var expectedMsg = 'gg';

    soap.createClient(__dirname + '/wsdl/elementref/foo.wsdl', {}, function (err, client) {
      assert.ok(!err);
      client.fooOp({ paymentRq: { attributes: { 'bar1:test': 'attr' }, bankSvcRq: { ':requestUID': '001' } } }, function (err, result) {
        assert.equal(client.lastMessage, expectedMsg);
        done();
      });
    });
  });

  it('should merge schema with attributes', (done) => {
    var expectedMsg = '<peatdef:AskPeat xmlns:peatdef="urn:peat.def" xmlns="urn:peat.def">' + '<peatdef:Question>How are you?</peatdef:Question>' + '</peatdef:AskPeat>';

    soap.createClient(__dirname + '/wsdl/mergeWithAttributes/main.wsdl', {}, function (err, client) {
      assert.ok(!err);
      client.AskPeat({ Question: 'How are you?' }, function (err, result) {
        assert.equal(client.lastMessage, expectedMsg);
        done();
      });
    });
  });

  it('should describe recursive wsdl with extended elements', (done) => {
    soap.createClient(__dirname + '/wsdl/extended_recursive.wsdl', function (err, client) {
      assert.ifError(err);
      var desc = client.describe();
      var personDescription = desc.Service1.BasicHttpBinding_IService1.GetPerson.output.GetPersonResult;
      assert.equal(personDescription, personDescription.Department.HeadOfDepartment);
      done();
    });
  });

  it('should describe referenced elements with type of the same name', (done) => {
    soap.createClient(__dirname + '/wsdl/ref_element_same_as_type.wsdl', function (err, client) {
      assert.ifError(err);
      var desc = client.describe();
      assert.equal(desc.MyService.MyPort.MyOperation.input.ExampleContent.MyID, 'xsd:string');
      done();
    });
  });

  it('should describe port type', (done) => {
    soap.createClient(__dirname + '/wsdl/ref_element_same_as_type.wsdl', function (err, client) {
      assert.ifError(err);
      var desc = client.wsdl.definitions.portTypes.MyPortType.description(client.wsdl.definitions);
      assert.equal(desc.MyOperation.input.ExampleContent.MyID, 'xsd:string');
      done();
    });
  });

  it('Should convert objects without prototypical chains to objects with prototypical chains', function () {
    var noPrototypeObj = Object.create(null);
    assert.ok(typeof noPrototypeObj.hasOwnProperty === 'undefined');
    noPrototypeObj.a = 'a';
    noPrototypeObj.b = 'b';
    const xml = fs.readFileSync(__dirname + '/wsdl/binding_document.wsdl', 'utf8');
    var processed = new WSDL(xml, __dirname + '/wsdl/binding_document.wsdl', {});
    processed.definitions = {
      schemas: {
        foo: {},
      },
    };
    var parsed = processed.objectToXML(noPrototypeObj, 'a', 'xsd', 'foo');
    assert.equal(parsed, '<a>a</a><b>b</b>');
  });

  it('Should create client with empty target namespace', (done) => {
    soap.createClient(__dirname + '/wsdl/emptyTargetNamespace.txt', function (err, client) {
      assert.equal(err, null);
      assert.equal(client.wsdl.definitions.schemas[undefined], undefined);
      done();
    });
  });

  it('Should create client even if the some of message definitions are missing', function (done) {
    soap.createClient(__dirname + '/wsdl/missing_message_definition.wsdl', function (err, client) {
      assert.equal(err, null);
      done();
    });
  });

  it('Should describe return correct result for attributes in complexTypeElement', function (done) {
    soap.createClient(__dirname + '/wsdl/wsdl_with_attributes.wsdl', function (err, client) {
      assert.ifError(err);
      var description = client.describe();

      assert.deepEqual(description.StockQuoteService.StockQuotePort.GetLastTradePrice.input[elements.AttributeElement.Symbol], {
        AttributeInOne: { type: 's:boolean', required: false },
        AttributeInTwo: { type: 's:boolean', required: true },
      });
      assert.deepEqual(description.StockQuoteService.StockQuotePort.GetLastTradePrice.output[elements.AttributeElement.Symbol], {
        AttributeOut: { type: 's:boolean', required: true },
      });

      assert.deepEqual(Object.keys(description.StockQuoteService.StockQuotePort.GetLastTradePrice.input), ['tickerSymbol']);
      assert.deepEqual(Object.keys(description.StockQuoteService.StockQuotePort.GetLastTradePrice.output), []);
      done();
    });
  });

  it('Should describe return correct result for attributes in complexTypeElement with restrictions', function (done) {
    soap.createClient(__dirname + '/wsdl/wsdl_with_restriction_attributes.wsdl', function (err, client) {
      assert.ifError(err);
      var description = client.describe();
      assert.deepStrictEqual(description.SampleService.SamplePort.GetPerson.output.ObjectDetails[elements.AttributeElement.Symbol], {
        id: { type: 'xsd:string', required: true },
        type: { type: 'xsd:long', required: true },
        internalName: { type: 'xsd:string', required: false },
        key: { type: 'xsd:string', required: false },
        origin: { type: 'xsd:string', required: false },
      });
      done();
    });
  });

  it('should describe correct service input/output when imports have different tns namespaces', function (done) {
    soap.createClient(__dirname + '/wsdl/tnsImportConflict/root.wsdl', function (err, client) {
      assert.ifError(err);
      var description = client.describe();
      assert.deepStrictEqual(description.TestService.TestPort.Test, {
        input: { val: 'xsd:string' },
        output: { val: 'xsd:string' },
      });
      done();
    });
  });

  it('should return the right amount of schemas with no targetNamespace', (done) => {
    soap.createClient(__dirname + '/wsdl/schema_with_no_targetnamespace.wsdl', function (err, client) {
      assert.ifError(err);
      assert.equal(Object.keys(client.wsdl.definitions.schemas).length, 2);
      assert.ok(client.wsdl.definitions.schemas.hasOwnProperty('http://www.Dummy.com/Common/Types') && client.wsdl.definitions.schemas.hasOwnProperty('http://www.Dummy.com/Name/Types'));
      done();
    });
  });

  it('should not return both schemas when targetNamespace is undefined (no imports)', (done) => {
    soap.createClient(__dirname + '/wsdl/schemas_without_targetnamespace.wsdl', function (err, client) {
      assert.ifError(err);
      assert.equal(Object.keys(client.wsdl.definitions.schemas).length, 1);
      done();
    });
  });
});
