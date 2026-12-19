'use strict';

var soap = require('..'),
  assert = require('assert');

// Capture the request XML without sending it.
function captureRequests(client) {
  client.httpClient.request = function (rurl, data, callback) {
    callback(null, { status: 200, data: '' }, data);
  };
}

describe('XML attribute escaping', function () {
  it('should escape attribute values passed as an object to addBodyAttribute', function (done) {
    soap.createClient(__dirname + '/wsdl/default_namespace.wsdl', function (err, client) {
      assert.ok(client);
      captureRequests(client);
      client.addBodyAttribute({ id: 'a"b&c<d>e\'f', note: 'x\ty\r\nz', cdata: '<![CDATA[x]]>' });
      client.MyOperation({}, function () {
        assert.ok(client.lastRequest.indexOf('<soap:Body id="a&quot;b&amp;c&lt;d&gt;e&apos;f" note="x&#x9;y&#xD;&#xA;z" cdata="&lt;![CDATA[x]]&gt;">') !== -1, client.lastRequest);
        done();
      });
    });
  });

  it('should keep attribute strings passed to addBodyAttribute unchanged', function (done) {
    soap.createClient(__dirname + '/wsdl/default_namespace.wsdl', function (err, client) {
      assert.ok(client);
      captureRequests(client);
      client.addBodyAttribute('wsu:Id="abc"');
      client.MyOperation({}, function () {
        assert.ok(client.lastRequest.indexOf('<soap:Body wsu:Id="abc">') !== -1, client.lastRequest);
        done();
      });
    });
  });

  it('should escape attribute values of RPC-style parameters', function (done) {
    soap.createClient(__dirname + '/wsdl/rpcexample.wsdl', function (err, client) {
      assert.ok(client);
      captureRequests(client);
      client.pullFile({ item: { attributes: { id: 'a"b&c<d>e\'f', cdata: '<![CDATA[x]]>', xsi_type: { type: 'Ty', xmlns: 'urn:test' } }, $value: 'v' } }, function () {
        assert.ok(client.lastRequest.indexOf('<item id="a&quot;b&amp;c&lt;d&gt;e&apos;f" cdata="&lt;![CDATA[x]]&gt;" xsi:type="ns1:Ty" xmlns:ns1="urn:test">v</item>') !== -1, client.lastRequest);
        done();
      });
    });
  });
});
