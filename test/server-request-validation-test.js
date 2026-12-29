'use strict';

var assert = require('assert');
var express = require('express');
var fs = require('fs');
var http = require('http');
var http2 = require('http2');
var https = require('https');

var soap = require('..');

var wsdl = fs.readFileSync('test/request-response-samples/DefaultNamespace__no_xmlns_prefix_used_for_default_namespace/soap.wsdl', 'utf8');
var invalidTargets = ['//', '///', '//?a=1', '/\\', '/\\[', '//a:99999/', 'http://['];

function requestHttp(server, target, callback) {
  var module = server instanceof https.Server ? https : http;
  var request = module.get(
    {
      host: '127.0.0.1',
      port: server.address().port,
      path: target,
      agent: false,
      rejectUnauthorized: false,
    },
    function (res) {
      res.resume();
      callback(null, res.statusCode);
    },
  );
  request.on('error', callback);
}

function requestHttp2(server, target, callback) {
  var client = http2.connect('http://127.0.0.1:' + server.address().port);
  var request = client.request({ ':path': target });
  request.on('response', function (headers) {
    request.resume();
    callback(null, headers[':status']);
  });
  request.on('error', function (err) {
    client.close();
    callback(err);
  });
  request.on('end', function () {
    client.close();
  });
}

function testServer(createServer, request, targets) {
  var server;
  targets = targets || invalidTargets;

  before(function (done) {
    server = createServer(function (req, res) {
      res.statusCode = 200;
      res.end('application route');
    });
    server.listen(0, '127.0.0.1', function () {
      soap.listen(server, { path: '/wsdl', services: { MyService: { MyServicePort: {} } }, xml: wsdl, callback: done });
    });
  });

  after(function (done) {
    server.close(done);
  });

  targets.forEach(function (target, index) {
    it('should return 400 for rejected target ' + (index + 1), function (done) {
      request(server, target, function (err, statusCode) {
        assert.ifError(err);
        assert.strictEqual(statusCode, 400);
        done();
      });
    });
  });

  ['/', '/wsdl?wsdl', '/wsdl'].forEach(function (target, index) {
    it('should continue handling accepted route ' + (index + 1), function (done) {
      request(server, target, function (err, statusCode) {
        assert.ifError(err);
        assert.strictEqual(statusCode, 200);
        done();
      });
    });
  });
}

describe('SOAP server request validation over HTTP', function () {
  testServer(http.createServer, requestHttp);
});

describe('SOAP server request validation over HTTPS', function () {
  var options = {
    key: fs.readFileSync('test/certs/agent2-key.pem'),
    cert: fs.readFileSync('test/certs/agent2-cert.pem'),
  };
  testServer(function (listener) {
    return https.createServer(options, listener);
  }, requestHttp);
});

describe('SOAP server request validation over HTTP/2', function () {
  testServer(http2.createServer, requestHttp2, invalidTargets.slice(0, -1));
});

describe('Express SOAP server request validation', function () {
  var app;
  var server;

  before(function (done) {
    app = express();
    server = app.listen(0, '127.0.0.1', function () {
      soap.listen(app, { path: '/', services: { MyService: { MyServicePort: {} } }, xml: wsdl, callback: done });
    });
  });

  after(function (done) {
    server.close(done);
  });

  ['//'].forEach(function (target) {
    it('should return 400 for an unsupported target without interrupting the app', function (done) {
      requestHttp(server, target, function (err, statusCode) {
        assert.ifError(err);
        assert.strictEqual(statusCode, 400);
        requestHttp(server, '/', function (nextErr, nextStatusCode) {
          assert.ifError(nextErr);
          assert.strictEqual(nextStatusCode, 200);
          done();
        });
      });
    });

    describe('SOAP serverless request validation', function () {
      it('should reject an unsupported target', function () {
        return new Promise(function (resolve, reject) {
          soap.listen(null, {
            path: '/wsdl',
            services: { MyService: { MyServicePort: {} } },
            xml: wsdl,
            callback: function (err, server) {
              if (err) {
                reject(err);
                return;
              }

              server.processRequest('<Envelope/>', { url: '//' }).then(function (response) {
                assert.strictEqual(response.statusCode, 400);
                resolve();
              }, reject);
            },
          });
        });
      });
    });
  });
});
