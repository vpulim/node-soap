'use strict';

var http = require('http'),
  assert = require('assert'),
  HttpClient = require('../lib/http.js').HttpClient;

// NTLM flags used by the fake server's Type 2 challenge
var NEGOTIATE_UNICODE = 0x00000001;
var NEGOTIATE_TARGET_INFO = 0x00800000;

// Type 2 challenge that does not advertise NTLM2 session security, so NTLMv2 is only used when it is forced
function createType2Message() {
  var target = Buffer.from('DOMAIN', 'ucs2');
  // AV pairs: MsvAvNbDomainName followed by MsvAvEOL
  var targetInfo = Buffer.concat([Buffer.from([2, 0, target.length, 0]), target, Buffer.from([0, 0, 0, 0])]);
  var header = Buffer.alloc(48);
  header.write('NTLMSSP\0', 0, 'ascii');
  header.writeUInt32LE(2, 8);
  header.writeUInt16LE(target.length, 12);
  header.writeUInt16LE(target.length, 14);
  header.writeUInt32LE(48, 16);
  header.writeUInt32LE(NEGOTIATE_UNICODE | NEGOTIATE_TARGET_INFO, 20);
  Buffer.from('0123456789abcdef', 'hex').copy(header, 24);
  header.writeUInt16LE(targetInfo.length, 40);
  header.writeUInt16LE(targetInfo.length, 42);
  header.writeUInt32LE(48 + target.length, 44);
  return 'NTLM ' + Buffer.concat([header, target, targetInfo]).toString('base64');
}

describe('NTLM requests', function () {
  var server;
  var url;
  var ntResponseLengths;

  before(function (done) {
    server = http.createServer(function (req, res) {
      var auth = req.headers.authorization || '';
      if (!auth.startsWith('NTLM ')) {
        res.writeHead(401, { 'WWW-Authenticate': 'NTLM' });
        return res.end();
      }
      var message = Buffer.from(auth.slice(5), 'base64');
      var type = message.readUInt32LE(8);
      if (type === 1) {
        res.writeHead(401, { 'WWW-Authenticate': createType2Message() });
        return res.end();
      }
      // Type 3: NTLMv1 responses are 24 bytes, NTLMv2 responses are longer
      ntResponseLengths.push(message.readUInt16LE(20));
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end('<ok/>');
    });
    server.listen(0, '127.0.0.1', function () {
      url = 'http://127.0.0.1:' + server.address().port + '/';
      done();
    });
  });

  beforeEach(function () {
    ntResponseLengths = [];
  });

  after(function (done) {
    server.close(done);
  });

  function request(exoptions, callback) {
    var options = Object.assign({ ntlm: true, username: 'admin', password: 'password1234', domain: 'DOMAIN' }, exoptions);
    new HttpClient().request(url, '<request/>', callback, {}, options);
  }

  it('should send an NTLMv1 response when the server does not advertise NTLMv2', function (done) {
    request({}, function (err) {
      try {
        assert.ifError(err);
        assert.deepStrictEqual(ntResponseLengths, [24]);
        done();
      } catch (e) {
        done(e);
      }
    });
  });

  it('should pass forceNtlmV2 to the NTLM client', function (done) {
    request({ forceNtlmV2: true }, function (err) {
      try {
        assert.ifError(err);
        assert.strictEqual(ntResponseLengths.length, 1);
        assert.ok(ntResponseLengths[0] > 24, 'expected an NTLMv2 response, got ' + ntResponseLengths[0] + ' bytes');
        done();
      } catch (e) {
        done(e);
      }
    });
  });
});
