/*
 * Copyright (c) 2011 Vinay Pulim <vinay@milewise.com>
 * MIT Licensed
 */

import * as req from 'axios';
import { NtlmClient } from 'axios-ntlm2';
import { randomUUID } from 'crypto';
import debugBuilder from 'debug';
import { ReadStream } from 'fs';
import { MIMEType } from 'whatwg-mimetype';
import { gzipSync } from 'zlib';
import { IExOptions, IHeaders, IHttpClient, IOptions } from './types';
import { parseMTOMResp, setProperty } from './utils';

const debug = debugBuilder('node-soap');
import { version } from '../package.json';

export interface IAttachment {
  name: string;
  contentId: string;
  mimetype: string;
  body: NodeJS.ReadableStream;
}

// The URL API normalizes away default ports (:80 on http, :443 on https),
// so parse the port from the raw URL string to preserve ports.
function getPortFromUrl(url: string): string {
  // Capture the authority section (everything between :// and the first /?#)
  const authorityMatch = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(url);
  if (!authorityMatch) {
    return '';
  }

  const hostPort = authorityMatch[1];

  // IPv6 address: [::1] or [::1]:port
  if (hostPort.startsWith('[')) {
    const bracketEnd = hostPort.indexOf(']');
    if (bracketEnd !== -1 && hostPort[bracketEnd + 1] === ':') {
      const port = hostPort.slice(bracketEnd + 2);
      return /^\d+$/.test(port) ? port : '';
    }
    return '';
  }

  // IPv4 / hostname: host or host:port
  const colonIndex = hostPort.lastIndexOf(':');
  if (colonIndex === -1) {
    return '';
  }
  const port = hostPort.slice(colonIndex + 1);
  return /^\d+$/.test(port) ? port : '';
}

// Add brackets to IPv6 addresses
function bracketIPv6(hostname: string): string {
  if (hostname.startsWith('[') || hostname.indexOf(':') === -1) {
    return hostname;
  }
  return `[${hostname}]`;
}

/**
 * A class representing the http client
 * @param {Object} [options] Options object. It allows the customization of
 * `request` module
 *
 * @constructor
 */
export class HttpClient implements IHttpClient {
  private _request: req.AxiosInstance;
  private options: IOptions;

  constructor(options?: IOptions) {
    options = options || {};
    this.options = options;
    this._request = options.request || req.create();
  }

  /**
   * Build the HTTP request (method, uri, headers, ...)
   * @param {String} rurl The resource url
   * @param {Object|String} data The payload
   * @param {Object} exheaders Extra http headers
   * @param {Object} exoptions Extra options
   * @returns {Object} The http request object for the `request` module
   */
  public buildRequest(rurl: string, data: any, exheaders?: IHeaders, exoptions: IExOptions = {}): any {
    const curl = new URL(rurl);
    const method = data ? 'POST' : 'GET';

    const port = getPortFromUrl(rurl);
    const host = port ? `${bracketIPv6(curl.hostname)}:${port}` : curl.host || curl.hostname;
    const headers: IHeaders = {
      'User-Agent': 'node-soap/' + version,
      'Accept': 'text/html,application/xhtml+xml,application/xml,text/xml;q=0.9,*/*;q=0.8',
      'Accept-Encoding': 'none',
      'Accept-Charset': 'utf-8',
      ...(exoptions.forever && { Connection: 'keep-alive' }),
      'Host': host,
    };
    const mergeOptions = ['headers'];

    const { attachments: _attachments, ...newExoptions } = exoptions;
    const attachments: IAttachment[] = _attachments || [];

    if (typeof data === 'string' && attachments.length === 0 && !exoptions.forceMTOM) {
      headers['Content-Length'] = Buffer.byteLength(data, 'utf8');
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }

    exheaders = exheaders || {};
    for (const attr of Object.keys(exheaders)) {
      setProperty(headers, attr, exheaders[attr]);
    }

    const options: req.AxiosRequestConfig = {
      url: curl.href,
      method: method,
      headers: headers,
      transformResponse: (data) => data,
    };
    if (!exoptions.ntlm) {
      options.validateStatus = null;
    }
    if (exoptions.forceMTOM || attachments.length > 0) {
      const start = randomUUID();
      let action = null;
      // Header names are case-insensitive and a Content-Type header is not
      // guaranteed to be present (e.g. when using HttpClient directly).
      for (const attr of Object.keys(headers)) {
        if (attr.toLowerCase() === 'content-type') {
          const contentType = headers[attr];
          if (typeof contentType === 'string') {
            for (const ct of contentType.split(';')) {
              const parameter = ct.trim();
              if (/^action\s*=/i.test(parameter)) {
                action = parameter;
              }
            }
          }
          delete headers[attr];
        }
      }
      const boundary = randomUUID();
      headers['Content-Type'] = 'multipart/related; type="application/xop+xml"; start="<' + start + '>"; start-info="text/xml"; boundary=' + boundary;
      if (action) {
        headers['Content-Type'] = headers['Content-Type'] + '; ' + action;
      }
      const multipart: any[] = [
        {
          'Content-Type': 'application/xop+xml; charset=UTF-8; type="text/xml"',
          'Content-ID': '<' + start + '>',
          'body': data,
        },
      ];

      attachments.forEach((attachment) => {
        multipart.push({
          'Content-Type': attachment.mimetype,
          'Content-Transfer-Encoding': 'binary',
          'Content-ID': '<' + attachment.contentId + '>',
          'Content-Disposition': 'attachment; filename="' + attachment.name + '"',
          'body': attachment.body,
        });
      });
      options.data = [Buffer.from(`--${boundary}\r\n`)];

      let multipartCount = 0;
      multipart.forEach((part) => {
        Object.keys(part).forEach((key) => {
          if (key !== 'body') {
            options.data.push(Buffer.from(`${key}: ${part[key]}\r\n`));
          }
        });
        options.data.push(Buffer.from('\r\n'), Buffer.from(part.body), Buffer.from(`\r\n--${boundary}${multipartCount === multipart.length - 1 ? '--' : ''}\r\n`));
        multipartCount++;
      });
      options.data = Buffer.concat(options.data);
    } else {
      options.data = data;
    }

    if (exoptions.forceGzip) {
      options.decompress = true;
      options.data = gzipSync(options.data);
      options.headers['Accept-Encoding'] = 'gzip,deflate';
      options.headers['Content-Encoding'] = 'gzip';
      // The body changed size, so a Content-Length set for the plain body
      // (above or via exheaders) no longer matches what will be sent.
      for (const attr of Object.keys(options.headers)) {
        if (attr.toLowerCase() === 'content-length') {
          options.headers[attr] = options.data.length;
        }
      }
    }

    for (const attr of Object.keys(newExoptions)) {
      if (mergeOptions.indexOf(attr) !== -1) {
        for (const header of Object.keys(exoptions[attr] ?? {})) {
          setProperty(options[attr], header, exoptions[attr][header]);
        }
      } else {
        setProperty(options, attr, exoptions[attr]);
      }
    }
    debug('Http request: %j', options);
    return options;
  }

  /**
   * Handle the http response
   * @param {Object} The req object
   * @param {Object} res The res object
   * @param {Object} body The http body
   * @param {Object} The parsed body
   */
  public handleResponse(req: req.AxiosPromise, res: req.AxiosResponse, body: any) {
    debug('Http response body: %j', body);
    if (typeof body === 'string') {
      // Remove any extra characters that appear before or after the SOAP envelope.
      const regex = /(?:<\?[^?]*\?>[\s]*)?<([^:]*):Envelope([\S\s]*)<\/\1:Envelope>/i;
      const match = body.replace(/<!--[\s\S]*?-->/, '').match(regex);
      if (match) {
        body = match[0];
      }
    }
    return body;
  }

  public request(rurl: string, data: any, callback: (error: any, res?: any, body?: any) => any, exheaders?: IHeaders, exoptions?: IExOptions) {
    const options = this.buildRequest(rurl, data, exheaders, exoptions);
    let req: req.AxiosPromise;
    if (exoptions !== undefined && exoptions.ntlm) {
      const ntlmReq = NtlmClient(
        {
          username: exoptions.username,
          password: exoptions.password,
          workstation: exoptions.workstation || '',
          domain: exoptions.domain || '',
          forceNtlmV2: exoptions.forceNtlmV2,
          channelBinding: exoptions.channelBinding,
        },
        // Change wanted in the OG PR:
        //{ httpAgent: exoptions.httpAgent, httpsAgent: exoptions.httpsAgent },
        // A better change per axios-ntlm API?
        options,
      );
      req = ntlmReq(options);
    } else {
      if (this.options.parseResponseAttachments || this.options.parseReponseAttachments) {
        options.responseType = 'arraybuffer';
        options.responseEncoding = 'binary';
      }
      req = this._request(options);
    }
    //eslint-disable-next-line @typescript-eslint/no-this-alias
    const _this = this;
    req.then(
      (res) => {
        const handleBody = (body?: string) => {
          res.data = this.handleResponse(req, res, body || res.data);
          callback(null, res, res.data);
          return res;
        };

        if (_this.options.parseResponseAttachments || _this.options.parseReponseAttachments) {
          const contentTypeHeader = res.headers['content-type'];
          const contentType = typeof contentTypeHeader === 'string' ? contentTypeHeader : Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : '';
          const isMultipartResp = contentType.toLowerCase().indexOf('multipart/related') > -1;
          if (isMultipartResp) {
            let boundary;
            const parsedContentType = new MIMEType(contentType);
            if (parsedContentType) {
              boundary = parsedContentType.parameters.get('boundary');
            }
            if (!boundary) {
              return callback(new Error('Missing boundary from content-type'));
            }
            return parseMTOMResp(res.data, boundary, (err, multipartResponse) => {
              if (err) {
                return callback(err);
              }
              // first part is the soap response
              const firstPart = multipartResponse.parts.shift();
              if (!firstPart || !firstPart.body) {
                return callback(new Error('Cannot parse multipart response'));
              }
              (res as any).mtomResponseAttachments = multipartResponse;
              return handleBody(firstPart.body.toString(_this.options.encoding || 'utf8'));
            });
          } else {
            return handleBody(res.data.toString(_this.options.encoding || 'utf8'));
          }
        } else {
          return handleBody();
        }
      },
      (err) => {
        return callback(err);
      },
    );
    return req;
  }

  public requestStream(rurl: string, data: any, exheaders?: IHeaders, exoptions?: IExOptions): req.AxiosPromise<ReadStream> {
    const options = this.buildRequest(rurl, data, exheaders, exoptions);
    options.responseType = 'stream';
    const req = this._request(options).then((res) => {
      res.data = this.handleResponse(req, res, res.data);
      return res;
    });
    return req;
  }
}
