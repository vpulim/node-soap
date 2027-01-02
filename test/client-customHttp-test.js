'use strict';

var fs = require('fs'),
  soap = require('..'),
  assert = require('assert'),
  duplexer = require('duplexer'),
  httpClient = require('../lib/http.js').HttpClient,
  stream = require('readable-stream'),
  util = require('util'),
  events = require('events'),
  semver = require('semver'),
  should = require('should');

it('should allow customization of httpClient and the wsdl file download should pass through it', function (done) {
  //Make a custom http agent to use streams instead on net socket
  function CustomAgent(options, socket) {
    var self = this;
    events.EventEmitter.call(this);
    self.requests = [];
    self.maxSockets = 1;
    self.proxyStream = socket;
    self.options = options || {};
    self.proxyOptions = {};
  }

  util.inherits(CustomAgent, events.EventEmitter);

  CustomAgent.prototype.addRequest = function (req, options) {
    req.onSocket(this.proxyStream);
  };

  //Create a duplex stream

  var httpReqStream = new stream.PassThrough();
  var httpResStream = new stream.PassThrough();
  var socketStream = duplexer(httpReqStream, httpResStream);

  // Node 4.x requires cork/uncork
  socketStream.cork = function () {};

  socketStream.uncork = function () {};

  socketStream.destroy = function () {};

  // axios calls this
  socketStream.setKeepAlive = function () {};

  // axios needs this since 1.13.2
  if (typeof socketStream?.setTimeout !== 'function') {
    socketStream.setTimeout = function () {};
  }

  //Custom httpClient
  class MyHttpClient extends httpClient {
    constructor(options, socket) {
      super(options);
      this.agent = new CustomAgent(options, socket);
    }
  }

  MyHttpClient.prototype.request = function (rurl, data, callback, exheaders, exoptions) {
    var self = this;
    var options = self.buildRequest(rurl, data, exheaders, exoptions);
    //Specify agent to use
    options.httpAgent = this.agent;
    var headers = options.headers;
    var req = self._request(options).then(
      function (res) {
        res.data = self.handleResponse(req, res, res.data);
        callback(null, res, res.data);
        if (headers.Connection !== 'keep-alive') {
          res.request.end(data);
        }
      },
      (err) => {
        return callback(err);
      },
    );
    return req;
  };

  var wsdl = fs.readFileSync('./test/wsdl/default_namespace.wsdl').toString('utf8');
  //Should be able to read from stream the request
  httpReqStream.once('readable', function readRequest() {
    var chunk = httpReqStream.read();
    should.exist(chunk);

    //This is for compatibility with old node releases <= 0.10
    //Hackish
    if (semver.lt(process.version, '0.11.0')) {
      socketStream.on('data', function (data) {
        socketStream.ondata(data, 0, 1984);
      });
    }
    //Now write the response with the wsdl
    var state = httpResStream.write('HTTP/1.1 200 OK\r\nContent-Type: text/xml; charset=utf-8\r\nContent-Length: ' + wsdl.length + '\r\n\r\n' + wsdl);
  });

  var httpCustomClient = new MyHttpClient({}, socketStream);
  var url = 'http://localhost:50000/Platform.asmx?wsdl';
  soap.createClient(url, { httpClient: httpCustomClient }, function (err, client) {
    assert.ok(client);
    assert.ifError(err);
    assert.equal(client.httpClient, httpCustomClient);
    var description = client.describe();
    assert.deepEqual(client.describe(), {
      MyService: {
        MyServicePort: {
          MyOperation: {
            input: {},
            output: {},
          },
        },
      },
    });
    done();
  });
});

it('should not append default ports to Host header', function () {
  var client = new httpClient();

  var httpsReq = client.buildRequest('https://example.com/service?wsdl', null);
  assert.equal(httpsReq.headers.Host, 'example.com');

  var httpReq = client.buildRequest('http://example.com/service?wsdl', null);
  assert.equal(httpReq.headers.Host, 'example.com');

  var explicitPortReq = client.buildRequest('https://example.com:8443/service?wsdl', null);
  assert.equal(explicitPortReq.headers.Host, 'example.com:8443');
});

it('should ignore null or undefined request option headers', function () {
  var client = new httpClient();
  for (const headers of [null, undefined]) {
    var request = client.buildRequest('http://example.com/service', 'body', {}, { headers });
    assert.equal(request.headers.Host, 'example.com');
  }
});

it('should set Content-Length to the gzipped body size when forceGzip is used', function () {
  var client = new httpClient();
  var data = '<soap:Envelope>' + 'x'.repeat(500) + '</soap:Envelope>';
  var request = client.buildRequest('http://example.com/service', data, { 'Content-Type': 'text/xml; charset=utf-8' }, { forceGzip: true });
  assert.equal(request.headers['Content-Encoding'], 'gzip');
  assert.equal(request.headers['Content-Length'], request.data.length);
  assert.notEqual(request.headers['Content-Length'], Buffer.byteLength(data, 'utf8'));
});

it('should build an MTOM request without a Content-Type header', function () {
  var client = new httpClient();
  var request = client.buildRequest('http://example.com/service', '<soap:Envelope/>', {}, { forceMTOM: true });
  assert.ok(request.headers['Content-Type'].indexOf('multipart/related') === 0);
});

it('should preserve the SOAP action from a lowercase content-type header in MTOM requests', function () {
  var client = new httpClient();
  var request = client.buildRequest('http://example.com/service', '<soap:Envelope/>', { 'content-type': 'application/soap+xml;charset=utf-8;action="urn:example"' }, { forceMTOM: true });
  assert.ok(request.headers['Content-Type'].indexOf('multipart/related') === 0);
  assert.ok(request.headers['Content-Type'].indexOf('action="urn:example"') > -1);
  assert.equal(request.headers['content-type'], undefined);
});
