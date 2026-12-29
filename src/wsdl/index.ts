/*
 * Copyright (c) 2011 Vinay Pulim <vinay@milewise.com>
 * MIT Licensed
 *
 */
/*jshint proto:true*/

import { ok as assert } from 'assert';
import debugBuilder from 'debug';
import * as fs from 'fs';
import { createNullObject, hasOwn, isPlainObject, mergeWith, setProperty } from '../utils';
import * as path from 'path';
import * as sax from 'sax';
import { HttpClient } from '../http';
import { NamespaceContext } from '../nscontext';
import { IOptions } from '../types';
import { findPrefix, splitQName, stripBom, TNS_PREFIX, xmlAttributeEscape, xmlEscape } from '../utils';
import * as elements from './elements';

const debug = debugBuilder('node-soap');

const XSI_URI = 'http://www.w3.org/2001/XMLSchema-instance';
const DEFAULT_ENVELOPE_URIS = ['http://schemas.xmlsoap.org/soap/envelope/', 'http://www.w3.org/2003/05/soap-envelope'];
const IMPORT_REDIRECT_POLICY = Symbol('node-soap.importRedirectPolicy');

export function trim(text) {
  return text.trim();
}

function appendColon(ns: string): string {
  return ns && ns.charAt(ns.length - 1) !== ':' ? ns + ':' : ns;
}

function noColonNameSpace(ns: string): string {
  return ns && ns.charAt(ns.length - 1) === ':' ? ns.substring(0, ns.length - 1) : ns;
}

interface IInitializedOptions extends IOptions {
  ignoredNamespaces?: string[];
}

export class WSDL {
  public ignoredNamespaces = ['tns', 'targetNamespace', 'typedNamespace'];
  public ignoreBaseNameSpaces = false;
  public valueKey = '$value';
  public xmlKey = '$xml';
  public xmlnsInEnvelope: string;
  public xmlnsInHeader: string;
  public uri: string;
  public definitions: elements.DefinitionsElement;
  public options: IInitializedOptions;
  /** @internal */
  public WSDL_CACHE;

  private callback: (err: Error, caller?) => void;
  private services: { [name: string]: elements.ServiceElement };
  private xml: string;
  private _includesWsdl;
  private _originalIgnoredNamespaces;

  constructor(definition: any, uri: string, options: IOptions) {
    let fromFunc;

    this.uri = uri;
    this.callback = () => {};
    this._includesWsdl = [];

    // initialize WSDL cache
    this.WSDL_CACHE = {};
    if (options && options.WSDL_CACHE) {
      this.WSDL_CACHE = options.WSDL_CACHE;
    }

    this._initializeOptions(options);

    if (typeof definition === 'string') {
      definition = stripBom(definition);
      fromFunc = this._fromXML;
    } else if (typeof definition === 'object') {
      fromFunc = this._fromServices;
    } else {
      throw new Error('WSDL constructor takes either an XML string or service definition');
    }

    process.nextTick(() => {
      try {
        fromFunc.call(this, definition);
      } catch (e) {
        return this.callback(e);
      }

      this.processIncludes((err) => {
        let name;
        if (err) {
          return this.callback(err);
        }

        try {
          this.definitions.deleteFixedAttrs();
          const services = (this.services = this.definitions.services);
          if (services) {
            for (name in services) {
              services[name].postProcess(this.definitions);
            }
          }
          const complexTypes = this.definitions.complexTypes;
          if (complexTypes) {
            for (name in complexTypes) {
              complexTypes[name].deleteFixedAttrs();
            }
          }

          // for document style, for every binding, prepare input message element name to (methodName, output message element name) mapping
          const bindings = this.definitions.bindings;
          for (const bindingName in bindings) {
            const binding = bindings[bindingName];
            if (typeof binding.style === 'undefined') {
              binding.style = 'document';
            }
            const methods = binding.methods;
            const topEls: elements.ITopElements = (binding.topElements = createNullObject());
            for (const methodName in methods) {
              if ((methods[methodName].style || binding.style) !== 'document') {
                continue;
              }
              if (methods[methodName].input) {
                const inputName = methods[methodName].input.$name;
                let outputName = '';
                if (methods[methodName].output) {
                  outputName = methods[methodName].output.$name;
                }
                setProperty(topEls, inputName, { methodName: methodName, outputName: outputName });
              }
            }
          }

          // prepare soap envelope xmlns definition string
          this.xmlnsInEnvelope = this._xmlnsMap();

          this.callback(err, this);
        } catch (e) {
          this.callback(e);
        }
      });
    });
  }

  public onReady(callback: (err: Error) => void): void {
    if (callback) {
      this.callback = callback;
    }
  }

  public processIncludes(callback) {
    const schemas = this.definitions.schemas;
    let includes: elements.IInclude[] = [];

    for (const ns in schemas) {
      const schema = schemas[ns];
      includes = includes.concat(schema.includes || []);
    }

    this._processNextInclude(includes, callback);
  }

  public describeServices() {
    const services = {};
    for (const name in this.services) {
      const service = this.services[name];
      setProperty(services, name, service.description(this.definitions));
    }
    return services;
  }

  public toXML() {
    return this.xml || '';
  }

  public getSaxStream(xml) {
    const saxStream = sax.createStream(true, null);
    xml.pipe(saxStream);

    return saxStream;
  }

  public xmlToObject(xml, callback?) {
    const p: any = typeof callback === 'function' ? {} : sax.parser(true, null);
    let objectName = null;
    const root: any = {};
    const schema = {
      Envelope: {
        Header: {
          Security: {
            UsernameToken: {
              Username: 'string',
              Password: 'string',
            },
          },
        },
        Body: {
          Fault: {
            faultcode: 'string',
            faultstring: 'string',
            detail: 'string',
          },
        },
      },
    };
    const stack: any[] = [{ name: null, object: root, schema: schema }];
    const acceptedEnvelopeURIs = this.options.wsdl_options?.acceptedEnvelopeURIs ?? DEFAULT_ENVELOPE_URIS;
    const xmlns: any = createNullObject();

    const refs = createNullObject();

    p.onopentag = (node) => {
      const nsName = node.name;
      const attrs: any = node.attributes;
      let name = splitQName(nsName).name;
      let attributeName;
      const top = stack[stack.length - 1];
      let topSchema = top.schema;
      const elementAttributes = {};
      let hasNonXmlnsAttribute = false;
      let hasNilAttribute = false;
      let xsiType;
      const namespaceChanges: Array<{ name: string; hadValue: boolean; value?: string }> = [];
      const obj = {};
      const originalName = name;

      if (attrs.href) {
        const id = attrs.href.substr(1);
        if (!refs[id]) {
          refs[id] = { hrefs: [], obj: null };
        }
        refs[id].hrefs.push({ par: top.object, key: name, obj: obj });
      }
      if (attrs.id) {
        if (!refs[attrs.id]) {
          refs[attrs.id] = { hrefs: [], obj: null };
        }
      }

      // Handle element attributes
      for (attributeName of Object.keys(attrs)) {
        const value = attrs[attributeName];
        if (/^xmlns:|^xmlns$/.test(attributeName)) {
          const name = splitQName(attributeName).name;
          namespaceChanges.push({
            name,
            hadValue: hasOwn(xmlns, name),
            value: xmlns[name],
          });
          setProperty(xmlns, name, value);
          continue;
        }
        hasNonXmlnsAttribute = true;
        setProperty(elementAttributes, attributeName, value);
      }

      for (attributeName of Object.keys(elementAttributes)) {
        const res = splitQName(attributeName);
        if (xmlns[res.prefix] === XSI_URI) {
          if (res.name === 'nil' && elementAttributes[attributeName] && (elementAttributes[attributeName].toLowerCase() === 'true' || elementAttributes[attributeName] === '1')) {
            hasNilAttribute = true;
          } else if (res.name === 'type') {
            xsiType = elementAttributes[attributeName];
          }
        }
      }

      if (hasNonXmlnsAttribute) {
        setProperty(obj, this.options.attributesKey, elementAttributes);
      }

      if (!objectName && top.isSoapBody && name !== 'Fault') {
        let message = hasOwn(this.definitions.messages, name) ? this.definitions.messages[name] : undefined;
        // Support RPC/literal messages where response body contains one element named
        // after the operation + 'Response'. See http://www.w3.org/TR/wsdl#_names
        if (!message) {
          try {
            // Determine if this is request or response
            let isInput = false;
            if (/Response$/.test(name)) {
              name = name.replace(/Response$/, '');
            } else if (/Request$/.test(name)) {
              isInput = true;
              name = name.replace(/Request$/, '');
            } else if (/Solicit$/.test(name)) {
              isInput = true;
              name = name.replace(/Solicit$/, '');
            }
            // Look up the appropriate message as given in the portType's operations
            const portTypes = this.definitions.portTypes;
            const portTypeNames = Object.keys(portTypes);

            for (const portTypeName of portTypeNames) {
              const portType = portTypes[portTypeName];
              const method = hasOwn(portType.methods, name) ? portType.methods[name] : undefined;

              if (!method) {
                continue;
              }

              try {
                if (isInput) {
                  name = method.input.$name;
                } else {
                  name = method.output.$name;
                }
                message = hasOwn(this.definitions.messages, name) ? this.definitions.messages[name] : undefined;
                break;
              } catch {
                throw new Error(`Failed to lookup message ${name} in methods`);
              }
            }
            if (!message) {
              throw new Error(`Could not find message ${name}`);
            }
            // 'cache' this alias to speed future lookups
            setProperty(this.definitions.messages, originalName, message);
          } catch (e) {
            if (this.options.returnFault) {
              p.onerror(e);
            }
          }
        }

        if (!message || typeof message.description !== 'function') {
          if (hasOwn(Object.prototype, originalName)) {
            throw {
              Fault: {
                faultcode: 500,
                faultstring: 'Invalid SOAP operation',
                detail: `Could not find message ${originalName}`,
                statusCode: 500,
              },
            };
          }
          throw new TypeError(`Cannot read properties of undefined (reading 'description') while looking up message ${originalName}`);
        }
        topSchema = message.description(this.definitions);
        objectName = originalName;
      }

      // Pick up the schema for the type specified in element's xsi:type attribute.
      let xsiTypeSchema;

      if (xsiType) {
        const type = splitQName(xsiType);
        let typeURI;
        if (type.prefix === TNS_PREFIX) {
          // In case of xsi:type = "MyType"
          typeURI = xmlns[type.prefix] || xmlns.xmlns;
        } else {
          typeURI = xmlns[type.prefix];
        }
        const typeDef = this.findSchemaObject(typeURI, type.name);
        if (typeDef) {
          xsiTypeSchema = typeDef.description(this.definitions);
        }
      }

      const arrayName = `${originalName}[]`;
      if (topSchema && hasOwn(topSchema, arrayName)) {
        name = arrayName;
      }
      const schemaFromParent = topSchema && (getOwn(topSchema, originalName) || getOwn(topSchema, arrayName) || getOwn(topSchema, name) || getOwn(topSchema, `${name}[]`));
      const responseMessage = this.definitions.messages && getOwn(this.definitions.messages, originalName);
      const responseSchema = responseMessage && typeof responseMessage.description === 'function' && responseMessage.description(this.definitions);
      const schemaName = xsiTypeSchema || schemaFromParent || (responseSchema && (getOwn(responseSchema, originalName) || getOwn(responseSchema, arrayName) || getOwn(responseSchema, name) || getOwn(responseSchema, `${name}[]`)));
      const prefixEnd = nsName.indexOf(':');
      const namespaceAttribute = prefixEnd === -1 ? 'xmlns' : 'xmlns:' + nsName.slice(0, prefixEnd);
      const isEnvelope = stack.length === 1 && originalName === 'Envelope';
      const isSoapBody =
        top.envelopeNamespace !== undefined && originalName === 'Body' && (attrs[namespaceAttribute] ?? top.envelopeAttributes[namespaceAttribute]) === top.envelopeNamespace && acceptedEnvelopeURIs.includes(top.envelopeNamespace);
      stack.push({
        name: originalName,
        object: obj,
        schema: schemaName,
        id: attrs.id,
        nil: hasNilAttribute,
        envelopeNamespace: isEnvelope ? attrs[namespaceAttribute] : undefined,
        envelopeAttributes: isEnvelope ? attrs : undefined,
        isSoapBody,
        namespaceChanges,
      });
    };

    p.onclosetag = (nsName) => {
      const cur: any = stack.pop();
      for (let i = cur.namespaceChanges.length - 1; i >= 0; i--) {
        const change = cur.namespaceChanges[i];
        if (change.hadValue) {
          setProperty(xmlns, change.name, change.value);
        } else {
          delete xmlns[change.name];
        }
      }
      let obj = cur.object;
      const top = stack[stack.length - 1];
      const topObject = top.object;
      const topSchema = top.schema;
      const name = splitQName(nsName).name;

      /**
       * When parsing a string element, we need to correctly transform `<tag></tag>`
       * to an empty string.
       */
      const isStringElement = typeof cur.schema === 'string' && splitQName(cur.schema).name === 'string';
      if (isStringElement) {
        if (typeof obj === 'object' && Object.keys(obj).length === 0) {
          obj = cur.object = this.options.preserveWhitespace ? cur.text || '' : '';
        }
      }

      if (cur.nil === true) {
        if (this.options.handleNilAsNull) {
          obj = null;
        } else {
          return;
        }
      }

      if (isPlainObject(obj) && !Object.keys(obj).length) {
        obj = null;
      }

      const arrayName = `${name}[]`;
      if (topSchema && hasOwn(topSchema, arrayName)) {
        if (!hasOwn(topObject, name)) {
          setProperty(topObject, name, []);
        }
        topObject[name].push(obj);
      } else if (hasOwn(topObject, name)) {
        if (!Array.isArray(topObject[name])) {
          topObject[name] = [topObject[name]];
        }
        topObject[name].push(obj);
      } else {
        setProperty(topObject, name, obj);
      }

      if (cur.id) {
        refs[cur.id].obj = obj;
      }
    };

    p.oncdata = (text) => {
      const originalText = text;
      text = trim(text);
      if (!text.length) {
        return;
      }

      if (/<\?xml[\s\S]+\?>/.test(text)) {
        const top = stack[stack.length - 1];
        const value = this.xmlToObject(text);
        if (getOwn(top.object, this.options.attributesKey)) {
          setProperty(top.object, this.options.valueKey, value);
        } else {
          top.object = value;
        }
      } else {
        p.ontext(originalText);
      }
    };

    p.onerror = (e) => {
      p.resume();
      throw {
        Fault: {
          faultcode: 500,
          faultstring: 'Invalid XML',
          detail: new Error(e).message,
          statusCode: 500,
        },
      };
    };

    p.ontext = (text) => {
      const top = stack[stack.length - 1];

      const originalText = text;
      text = trim(text);
      if (!text.length) {
        if (this.options.preserveWhitespace) {
          top.text = (top.text || '') + originalText;
        }
        return;
      }

      const name = splitQName(top.schema).name;
      let value;

      if (this.options && this.options.customDeserializer && hasOwn(this.options.customDeserializer, name)) {
        value = this.options.customDeserializer[name](text, top);
      } else {
        if (name === 'int' || name === 'integer' || name === 'short' || name === 'long') {
          value = parseInt(text, 10);
        } else if (name === 'double' || name === 'float' || name === 'decimal') {
          value = Number(text);
        } else if (name === 'bool' || name === 'boolean') {
          value = text.toLowerCase() === 'true' || text === '1';
        } else if (name === 'dateTime' || name === 'date') {
          value = new Date(text);
        } else {
          if (this.options.preserveWhitespace) {
            text = originalText;
          }
          // handle string or other types
          // sax can emit the text of one element in several pieces, so append to the text already stored
          const previous = getOwn(top.object, this.options.attributesKey) ? getOwn(top.object, this.options.valueKey) : top.object;
          value = typeof previous === 'string' ? previous + text : text;
        }
      }

      if (getOwn(top.object, this.options.attributesKey)) {
        setProperty(top.object, this.options.valueKey, value);
      } else {
        top.object = value;
      }
    };

    if (typeof callback === 'function') {
      // we be streaming
      const saxStream = sax.createStream(true, null);
      saxStream.on('opentag', p.onopentag);
      saxStream.on('closetag', p.onclosetag);
      saxStream.on('cdata', p.oncdata);
      saxStream.on('text', p.ontext);
      xml
        .pipe(saxStream)
        .on('error', (err) => {
          callback(err);
        })
        .on('end', () => {
          let r;
          try {
            r = finish();
          } catch (e) {
            return callback(e);
          }
          callback(null, r);
        });
      return;
    }
    p.write(xml).close();

    return finish();

    function finish() {
      // MultiRef support: merge objects instead of replacing
      for (const n of Object.keys(refs)) {
        const ref = refs[n];
        for (const href of ref.hrefs) {
          if (ref.obj && typeof ref.obj === 'object') {
            for (const key of Object.keys(ref.obj)) {
              setProperty(href.obj, key, ref.obj[key]);
            }
          }
        }
      }

      if (hasOwn(root, 'Envelope') && root.Envelope) {
        const body = root.Envelope.Body;
        if (body && body.Fault) {
          const fault = body.Fault;
          let code = fault.faultcode && fault.faultcode.$value;
          let string = fault.faultstring && fault.faultstring.$value;
          let detail = fault.detail && fault.detail.$value;

          code = code || fault.faultcode;
          string = string || fault.faultstring;
          detail = detail || fault.detail;
          // SOAP 1.2
          code = code || (fault.Code && `${fault.Code.Value}: ${fault.Code.Subcode && fault.Code.Subcode.Value}`);
          string = string || (fault.Reason && fault.Reason.Text.$value);
          string = string || (fault.Reason && fault.Reason.Text);
          detail = detail || fault.Detail;

          const error: any = new Error(code + ': ' + string + (detail ? ': ' + JSON.stringify(detail) : ''));

          error.root = root;
          throw error;
        }
        return root.Envelope;
      }
      return root;
    }

    function getOwn(object, key) {
      return object && hasOwn(object, key) ? object[key] : undefined;
    }
  }

  /**
   * Look up a XSD type or element by namespace URI and name
   * @param {String} nsURI Namespace URI
   * @param {String} qname Local or qualified name
   * @returns {*} The XSD type/element definition
   */
  public findSchemaObject(nsURI: string, qname: string) {
    if (!nsURI || !qname) {
      return null;
    }

    let def = null;

    if (this.definitions.schemas) {
      const schema = this.definitions.schemas[nsURI];
      if (schema) {
        if (qname.indexOf(':') !== -1) {
          qname = qname.substring(qname.indexOf(':') + 1, qname.length);
        }

        // if the client passed an input element which has a `$lookupType` property instead of `$type`
        // the `def` is found in `schema.elements`.
        def = schema.complexTypes[qname] || schema.types[qname] || schema.elements[qname];
      }
    }

    return def;
  }

  /**
   * Create document style xml string from the parameters
   * @param {String} name
   * @param {*} params
   * @param {String} nsPrefix
   * @param {String} nsURI
   * @param {String} type
   */
  public objectToDocumentXML(name: string, params, nsPrefix: string, nsURI?: string, type?: string, options?: any) {
    // If user supplies XML already, just use that.  XML Declaration should not be present.
    if (params && params._xml) {
      return params._xml;
    }
    const args = {};
    const opts = options || {};
    if (opts.overrideBaseElement) {
      Object.keys(params).forEach((k: string) => {
        setProperty(args, k, params[k]);
      });
    } else {
      setProperty(args, name, params);
    }
    const parameterTypeObj = type ? this.findSchemaObject(nsURI, type) : null;
    return this.objectToXML(args, null, nsPrefix, nsURI, true, null, parameterTypeObj);
  }

  /**
   * Create RPC style xml string from the parameters
   * @param {String} name
   * @param {*} params
   * @param {String} nsPrefix
   * @param {String} nsURI
   * @returns {string}
   */
  public objectToRpcXML(name: string, params, nsPrefix: string, nsURI: string, isParts?: boolean) {
    const parts = [];
    const defs = this.definitions;
    const nsAttrName = '_xmlns';

    nsPrefix = nsPrefix || findPrefix(defs.xmlns, nsURI);

    nsURI = nsURI || defs.xmlns[nsPrefix];
    nsPrefix = nsPrefix === TNS_PREFIX ? '' : nsPrefix + ':';

    parts.push(['<', nsPrefix, name, '>'].join(''));

    for (const key in params) {
      if (!Object.prototype.hasOwnProperty.call(params, key)) {
        continue;
      }
      if (key !== nsAttrName) {
        const value = params[key];
        if (key === this.options.xmlKey) {
          parts.push(this.objectToXML({ [key]: value }, null, nsPrefix, nsURI));
        } else {
          const prefixedKey = (isParts ? '' : nsPrefix) + key;
          const attributes = [];
          if (typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, this.options.attributesKey)) {
            attributes.push(this.processAttributes(value, new NamespaceContext()));
          }
          parts.push(['<', prefixedKey].concat(attributes).concat('>').join(''));
          parts.push(typeof value === 'object' ? this.objectToXML(value, key, nsPrefix, nsURI) : xmlEscape(value));
          parts.push(['</', prefixedKey, '>'].join(''));
        }
      }
    }
    parts.push(['</', nsPrefix, name, '>'].join(''));
    return parts.join('');
  }

  public isIgnoredNameSpace(ns: string): boolean {
    return this.options.ignoredNamespaces.indexOf(ns) > -1;
  }

  public filterOutIgnoredNameSpace(ns: string): string {
    const namespace = noColonNameSpace(ns);
    return this.isIgnoredNameSpace(namespace) ? '' : namespace;
  }

  /**
   * Convert an object to XML.  This is a recursive method as it calls itself.
   *
   * @param {Object} obj the object to convert.
   * @param {String} name the name of the element (if the object being traversed is
   * an element).
   * @param {String} nsPrefix the namespace prefix of the object I.E. xsd.
   * @param {String} nsURI the full namespace of the object I.E. http://w3.org/schema.
   * @param {Boolean} isFirst whether or not this is the first item being traversed.
   * @param {?} xmlnsAttr
   * @param {?} parameterTypeObject
   * @param {NamespaceContext} nsContext Namespace context
   */
  public objectToXML(obj, name: string, nsPrefix: any, nsURI: string, isFirst?: boolean, xmlnsAttr?, schemaObject?, nsContext?: NamespaceContext) {
    const schema = this.definitions.schemas[nsURI];

    if (this.options.overrideElementKey && Object.keys(this.options.overrideElementKey).length > 0) {
      for (const key in this.options.overrideElementKey) {
        const overrideKey = this.options.overrideElementKey[key];
        if (obj && obj[key]) {
          Object.defineProperty(obj, overrideKey, Object.getOwnPropertyDescriptor(obj, key));
          delete obj[key];
        }
      }
    }

    let parentNsPrefix = nsPrefix ? nsPrefix.parent : undefined;
    if (typeof parentNsPrefix !== 'undefined') {
      // we got the parentNsPrefix for our array. setting the namespace-variable back to the current namespace string
      nsPrefix = nsPrefix.current;
    }

    parentNsPrefix = noColonNameSpace(parentNsPrefix);
    if (this.isIgnoredNameSpace(parentNsPrefix)) {
      parentNsPrefix = '';
    }

    const soapHeader = !schema;
    const qualified = schema && schema.$elementFormDefault === 'qualified';
    const parts = [];
    const prefixNamespace = (nsPrefix || qualified) && nsPrefix !== TNS_PREFIX;

    let xmlnsAttrib = '';
    if (nsURI && isFirst) {
      if (this.options.overrideRootElement && this.options.overrideRootElement.xmlnsAttributes) {
        this.options.overrideRootElement.xmlnsAttributes.forEach((attribute) => {
          xmlnsAttrib += ' ' + attribute.name + '="' + attribute.value + '"';
        });
      } else {
        if (prefixNamespace && !this.isIgnoredNameSpace(nsPrefix)) {
          // resolve the prefix namespace
          xmlnsAttrib += ' xmlns:' + nsPrefix + '="' + nsURI + '"';
        }
        // only add default namespace if the schema elementFormDefault is qualified
        if (qualified || soapHeader) {
          xmlnsAttrib += ' xmlns="' + nsURI + '"';
        }
      }
    }

    if (!nsContext) {
      nsContext = new NamespaceContext();
      nsContext.declareNamespace(nsPrefix, nsURI);
    } else {
      nsContext.pushContext();
    }

    // explicitly use xmlns attribute if available
    if (xmlnsAttr && !(this.options.overrideRootElement && this.options.overrideRootElement.xmlnsAttributes)) {
      xmlnsAttrib = xmlnsAttr;
    }

    let ns = '';

    if (this.options.overrideRootElement && isFirst) {
      ns = this.options.overrideRootElement.namespace;
    } else if (prefixNamespace && (qualified || isFirst || soapHeader) && !this.isIgnoredNameSpace(nsPrefix)) {
      ns = nsPrefix;
    }

    let i;
    let n;
    // start building out XML string.
    if (Array.isArray(obj)) {
      let nonSubNameSpace = '';
      let emptyNonSubNameSpaceForArray = false;
      const nameWithNsRegex = /^([^:]+):([^:]+)$/.exec(name);
      if (nameWithNsRegex) {
        nonSubNameSpace = nameWithNsRegex[1];
        name = nameWithNsRegex[2];
      } else if (name[0] === ':') {
        emptyNonSubNameSpaceForArray = true;
        name = name.substr(1);
      }

      for (i = 0, n = obj.length; i < n; i++) {
        const item = obj[i];
        const isArrayWithChoiceTagContainer = name === this.options.arrayWithChoiceTag;
        const arrayAttr = isArrayWithChoiceTagContainer ? '' : this.processAttributes(item, nsContext);
        const correctOuterNsPrefix = nonSubNameSpace || parentNsPrefix || ns; // using the parent namespace prefix if given

        const body = this.objectToXML(item, name, nsPrefix, nsURI, false, null, schemaObject, nsContext);

        if (isArrayWithChoiceTagContainer) {
          parts.push(body);
        } else {
          let openingTagParts = ['<', name, arrayAttr, xmlnsAttrib];
          if (!emptyNonSubNameSpaceForArray) {
            openingTagParts = ['<', appendColon(correctOuterNsPrefix), name, arrayAttr, xmlnsAttrib];
          }

          if (body === '' && this.options.useEmptyTag) {
            // Use empty (self-closing) tags if no contents
            openingTagParts.push(' />');
            parts.push(openingTagParts.join(''));
          } else {
            openingTagParts.push('>');
            if (this.options.namespaceArrayElements || i === 0) {
              parts.push(openingTagParts.join(''));
            }
            parts.push(body);
            if (this.options.namespaceArrayElements || i === n - 1) {
              if (emptyNonSubNameSpaceForArray) {
                parts.push(['</', name, '>'].join(''));
              } else {
                parts.push(['</', appendColon(correctOuterNsPrefix), name, '>'].join(''));
              }
            }
          }
        }
      }
    } else if (obj !== null && typeof obj === 'object') {
      let currentChildXmlnsAttrib = '';

      const orderedKeys = this._addSpecialKeys(obj, this._orderElementKeys(obj, schemaObject, schema));

      for (name of orderedKeys) {
        // Happens when Object.create(null) is used, it will not inherit the Object prototype
        if (!obj.hasOwnProperty) {
          obj = Object.assign({}, obj);
        }
        if (!Object.prototype.hasOwnProperty.call(obj, name)) {
          continue;
        }
        // don't process attributes as element
        if (name === this.options.attributesKey) {
          continue;
        }
        // Its the value of a xml object. Return it directly.
        if (name === this.options.xmlKey) {
          nsContext.popContext();
          return obj[name];
        }
        // Its the value of an item. Return it directly.
        if (name === this.options.valueKey) {
          nsContext.popContext();
          return xmlEscape(obj[name]);
        }

        const child = obj[name];
        if (typeof child === 'undefined') {
          continue;
        }

        const attr = this.processAttributes(child, nsContext);

        let value = '';
        let nonSubNameSpace = '';
        let emptyNonSubNameSpace = false;

        const nameWithNsRegex = /^([^:]+):([^:]+)$/.exec(name);
        if (nameWithNsRegex) {
          nonSubNameSpace = nameWithNsRegex[1] + ':';
          name = nameWithNsRegex[2];
        } else if (name[0] === ':') {
          emptyNonSubNameSpace = true;
          name = name.substr(1);
        }

        if (isFirst) {
          value = this.objectToXML(child, name, nsPrefix, nsURI, false, null, schemaObject, nsContext);
        } else {
          if (this.definitions.schemas) {
            if (schema) {
              const childSchemaObject = this.findChildSchemaObject(schemaObject, name);
              // find sub namespace if not a primitive
              if (childSchemaObject && ((childSchemaObject.$type && childSchemaObject.$type.indexOf('xsd:') === -1) || childSchemaObject.$ref || childSchemaObject.$name)) {
                /*if the base name space of the children is not in the ingoredSchemaNamspaces we use it.
                 This is because in some services the child nodes do not need the baseNameSpace.
                 */

                let childNsPrefix: any = '';
                let childName = '';
                let childNsURI;
                let childXmlnsAttrib = '';

                let elementQName = childSchemaObject.$ref || childSchemaObject.$name;
                if (elementQName) {
                  elementQName = splitQName(elementQName);
                  childName = elementQName.name;
                  if (elementQName.prefix === TNS_PREFIX) {
                    // Local element
                    childNsURI = childSchemaObject.$targetNamespace || childSchemaObject.targetNamespace;
                    // Reuse the prefix of the enclosing element when it is bound to the same namespace
                    // and is not ignored; otherwise prefer the prefix that the WSDL declares, then a generated one.
                    // overrideRootElement.xmlnsAttributes replaces the root declarations. Reuse the prefix only
                    // when those declarations still bind it to the child's namespace.
                    const rootXmlnsAttributes = this.options.overrideRootElement && this.options.overrideRootElement.xmlnsAttributes;
                    const enclosingPrefixIsDeclared = !rootXmlnsAttributes || rootXmlnsAttributes.some((attribute) => typeof nsPrefix === 'string' && attribute.name === `xmlns:${nsPrefix}` && attribute.value === childNsURI);
                    const enclosingPrefix =
                      enclosingPrefixIsDeclared && typeof nsPrefix === 'string' && nsPrefix && nsPrefix !== TNS_PREFIX && !this.isIgnoredNameSpace(nsPrefix) && nsContext.getNamespaceURI(nsPrefix) === childNsURI ? nsPrefix : undefined;
                    childNsPrefix = enclosingPrefix || findPrefix(this.definitions.xmlns, childNsURI) || nsContext.registerNamespace(childNsURI);
                    if (this.isIgnoredNameSpace(childNsPrefix)) {
                      childNsPrefix = nsPrefix;
                    }
                  } else {
                    childNsPrefix = elementQName.prefix;
                    if (this.isIgnoredNameSpace(childNsPrefix)) {
                      childNsPrefix = nsPrefix;
                    }
                    childNsURI = schema.xmlns[childNsPrefix] || this.definitions.xmlns[childNsPrefix];
                  }

                  let unqualified = false;
                  // Check qualification form for local elements
                  if (childSchemaObject.$name && childSchemaObject.targetNamespace === undefined) {
                    if (childSchemaObject.$form === 'unqualified') {
                      unqualified = true;
                    } else if (childSchemaObject.$form === 'qualified') {
                      unqualified = false;
                    } else {
                      unqualified = schema.$elementFormDefault !== 'qualified';
                    }
                  }
                  if (unqualified) {
                    childNsPrefix = '';
                  }

                  if (childNsURI && childNsPrefix) {
                    if (nsContext.declareNamespace(childNsPrefix, childNsURI)) {
                      childXmlnsAttrib = ' xmlns:' + childNsPrefix + '="' + childNsURI + '"';
                      if (!xmlnsAttrib.includes(childNsPrefix)) {
                        currentChildXmlnsAttrib = childXmlnsAttrib;
                        xmlnsAttrib += childXmlnsAttrib;
                      }
                    }
                  }
                }

                let resolvedChildSchemaObject;
                if (childSchemaObject.$type) {
                  const typeQName = splitQName(childSchemaObject.$type);
                  const typePrefix = childSchemaObject.$baseNameSpace || typeQName.prefix;
                  const typeURI = schema.xmlns[typePrefix] || this.definitions.xmlns[typePrefix];
                  childNsURI = typeURI;
                  if (typeURI !== 'http://www.w3.org/2001/XMLSchema' && typePrefix !== TNS_PREFIX) {
                    // Add the prefix/namespace mapping, but not declare it
                    nsContext.addNamespace(typePrefix, typeURI);
                  }
                  resolvedChildSchemaObject = this.findSchemaType(typeQName.name, typeURI) || childSchemaObject;
                } else {
                  resolvedChildSchemaObject = this.findSchemaObject(childNsURI, childName) || childSchemaObject;
                }

                if (childSchemaObject.$baseNameSpace && this.options.ignoreBaseNameSpaces) {
                  childNsPrefix = nsPrefix;
                  childNsURI = nsURI;
                }

                if (this.options.ignoreBaseNameSpaces) {
                  childNsPrefix = '';
                  childNsURI = '';
                }

                ns = childNsPrefix;

                if (Array.isArray(child)) {
                  // for arrays, we need to remember the current namespace
                  childNsPrefix = {
                    current: childNsPrefix,
                    parent: ns,
                  };
                  childXmlnsAttrib = childXmlnsAttrib && childXmlnsAttrib.length ? childXmlnsAttrib : currentChildXmlnsAttrib;
                } else {
                  // parent (array) already got the namespace
                  childXmlnsAttrib = null;
                }

                value = this.objectToXML(child, name, childNsPrefix, childNsURI, false, childXmlnsAttrib, resolvedChildSchemaObject, nsContext);
              } else if (obj[this.options.attributesKey] && obj[this.options.attributesKey].xsi_type) {
                nonSubNameSpace = obj[this.options.attributesKey].xsi_type.prefix;
                nsContext.addNamespace(obj[this.options.attributesKey].xsi_type.prefix, obj[this.options.attributesKey].xsi_type.xmlns);
                value = this.objectToXML(child, name, obj[this.options.attributesKey].xsi_type.prefix, obj[this.options.attributesKey].xsi_type.xmlns, false, null, null, nsContext);
              } else {
                if (Array.isArray(child)) {
                  if (emptyNonSubNameSpace) {
                    name = ':' + name;
                  } else {
                    name = nonSubNameSpace + name;
                  }
                }

                value = this.objectToXML(child, name, nsPrefix, nsURI, false, null, name === this.options.arrayWithChoiceTag ? schemaObject : null, nsContext);
              }
            } else {
              value = this.objectToXML(child, name, nsPrefix, nsURI, false, null, null, nsContext);
            }
          }
        }

        ns = noColonNameSpace(ns);
        if (prefixNamespace && !qualified && isFirst && !this.options.overrideRootElement) {
          ns = nsPrefix;
        } else if (this.isIgnoredNameSpace(ns)) {
          ns = '';
        }

        const useEmptyTag = !value && this.options.useEmptyTag;
        if (!Array.isArray(child)) {
          // start tag
          parts.push(['<', emptyNonSubNameSpace ? '' : appendColon(nonSubNameSpace || ns), name, attr, xmlnsAttrib, child === null ? ' xsi:nil="true"' : '', useEmptyTag ? ' />' : '>'].join(''));
        }

        if (!useEmptyTag) {
          parts.push(value);
          if (!Array.isArray(child)) {
            // end tag
            parts.push(['</', emptyNonSubNameSpace ? '' : appendColon(nonSubNameSpace || ns), name, '>'].join(''));
          }
        }
      }
    } else if (obj !== undefined) {
      parts.push(this.options.escapeXML ? xmlEscape(obj) : obj);
    }
    nsContext.popContext();
    return parts.join('');
  }

  public processAttributes(child: any, nsContext: NamespaceContext): string {
    let attr = '';

    if (child === null || child === undefined) {
      child = [];
    }

    const attrObj = child[this.options.attributesKey] || {};
    if (attrObj && attrObj.xsi_type) {
      const xsiType = attrObj.xsi_type;

      let prefix = xsiType.prefix || xsiType.namespace;
      if (xsiType.xmlns) {
        // Generate a new namespace for complex extension if one not provided
        if (!prefix) {
          prefix = nsContext.registerNamespace(xsiType.xmlns);
        } else {
          nsContext.declareNamespace(prefix, xsiType.xmlns);
        }
        xsiType.prefix = prefix;
      }
    }

    Object.keys(attrObj).forEach((k) => {
      const v = attrObj[k];
      if (k === 'xsi_type') {
        let name = v.type;
        if (v.prefix) {
          name = `${v.prefix}:${name}`;
        }
        attr += ` xsi:type="${xmlAttributeEscape(name)}"`;
        if (v.xmlns) {
          attr += ` xmlns:${v.prefix}="${xmlAttributeEscape(v.xmlns)}"`;
        }
      } else {
        // https://github.com/vpulim/node-soap/issues/1510
        attr += ` ${k}="${xmlAttributeEscape(v)}"`;
      }
    });

    return attr;
  }

  /**
   * Look up a schema type definition
   * @param name
   * @param nsURI
   * @returns {*}
   */
  public findSchemaType(name: any, nsURI: any): any {
    if (!this.definitions.schemas || !name || !nsURI) {
      return null;
    }

    const schema = this.definitions.schemas[nsURI];
    if (!schema || !schema.complexTypes) {
      return null;
    }

    return schema.complexTypes[name];
  }

  public findChildSchemaObject(parameterTypeObj: any, childName: any, backtrace?: any, namespaceURI?: string): any {
    if (!parameterTypeObj || !childName) {
      return null;
    }

    namespaceURI = namespaceURI || parameterTypeObj.$targetNamespace || parameterTypeObj.targetNamespace;

    if (!backtrace) {
      backtrace = [];
    }

    if (backtrace.indexOf(parameterTypeObj) >= 0) {
      // We've recursed back to ourselves; break.
      return null;
    } else {
      backtrace = backtrace.concat([parameterTypeObj]);
    }

    let found = null;
    //eslint-disable-next-line no-useless-assignment
    let i = 0;
    let ref;

    if (Array.isArray(parameterTypeObj.$lookupTypes) && parameterTypeObj.$lookupTypes.length) {
      const types = parameterTypeObj.$lookupTypes;

      for (i = 0; i < types.length; i++) {
        const typeObj = types[i];

        if (typeObj.$name === childName) {
          found = typeObj;
          break;
        }
      }
    }

    const object = parameterTypeObj;
    if (object.$name === childName && object.name === 'element') {
      if (!object.$targetNamespace && namespaceURI) {
        object.$targetNamespace = namespaceURI;
      }
      return object;
    }
    if (object.$ref) {
      ref = splitQName(object.$ref);
      if (ref.name === childName) {
        return object;
      }
    }

    let childNsURI;

    // want to avoid unecessary recursion to improve performance
    if (object.$type && backtrace.length === 1) {
      const typeInfo = splitQName(object.$type);
      if (typeInfo.prefix === TNS_PREFIX) {
        childNsURI = parameterTypeObj.$targetNamespace;
      } else {
        childNsURI = this.definitions.xmlns[typeInfo.prefix];
      }
      const typeDef = this.findSchemaType(typeInfo.name, childNsURI);
      if (typeDef) {
        return this.findChildSchemaObject(typeDef, childName, backtrace, childNsURI);
      }
    }

    // handle $base (e.g. for ExtensionElement) like $type
    if (object.$base && (!Array.isArray(object.children) || !object.children.length)) {
      const baseInfo = splitQName(object.$base);
      childNsURI = parameterTypeObj.$targetNamespace;
      if (baseInfo.prefix !== TNS_PREFIX) {
        childNsURI = this.definitions.xmlns[baseInfo.prefix];
      }
      const baseDef = this.findSchemaType(baseInfo.name, childNsURI);
      if (baseDef) {
        return this.findChildSchemaObject(baseDef, childName, backtrace, childNsURI);
      }
    }

    if (Array.isArray(object.children) && object.children.length > 0) {
      for (const child of object.children) {
        found = this.findChildSchemaObject(child, childName, backtrace, namespaceURI);
        if (found) {
          break;
        }

        if (child.$base) {
          const baseQName = splitQName(child.$base);
          const childNameSpace = baseQName.prefix === TNS_PREFIX ? '' : baseQName.prefix;
          childNsURI = child.xmlns[baseQName.prefix] || child.schemaXmlns[baseQName.prefix] || (baseQName.prefix === TNS_PREFIX && (child.$targetNamespace || child.targetNamespace || namespaceURI));

          const foundBase = this.findSchemaType(baseQName.name, childNsURI);

          if (foundBase) {
            found = this.findChildSchemaObject(foundBase, childName, backtrace, childNsURI);

            if (found) {
              found.$baseNameSpace = childNameSpace;
              break;
            }
          }
        }
      }
    }

    if (!found && object.$name === childName) {
      if (!object.$targetNamespace && namespaceURI) {
        object.$targetNamespace = namespaceURI;
      }
      return object;
    }

    return found;
  }

  private _initializeOptions(options: any) {
    this._originalIgnoredNamespaces = (options || {}).ignoredNamespaces;
    this.options = {};

    const ignoredNamespaces = options ? options.ignoredNamespaces : null;

    if (ignoredNamespaces && (Array.isArray(ignoredNamespaces.namespaces) || typeof ignoredNamespaces.namespaces === 'string')) {
      if (ignoredNamespaces.override) {
        this.options.ignoredNamespaces = ignoredNamespaces.namespaces;
      } else {
        this.options.ignoredNamespaces = this.ignoredNamespaces.concat(ignoredNamespaces.namespaces);
      }
    } else {
      this.options.ignoredNamespaces = this.ignoredNamespaces;
    }

    this.options.valueKey = options.valueKey || this.valueKey;
    this.options.xmlKey = options.xmlKey || this.xmlKey;
    if (options.escapeXML !== undefined) {
      this.options.escapeXML = options.escapeXML;
    } else {
      this.options.escapeXML = true;
    }
    if (options.returnFault !== undefined) {
      this.options.returnFault = options.returnFault;
    } else {
      this.options.returnFault = false;
    }
    this.options.handleNilAsNull = !!options.handleNilAsNull;

    if (options.namespaceArrayElements !== undefined) {
      this.options.namespaceArrayElements = options.namespaceArrayElements;
    } else {
      this.options.namespaceArrayElements = true;
    }
    this.options.arrayWithChoiceTag = options.arrayWithChoiceTag;

    // Allow any request headers to keep passing through
    this.options.wsdl_headers = options.wsdl_headers;
    this.options.wsdl_options = options.wsdl_options;
    if (options.httpClient) {
      this.options.httpClient = options.httpClient;
    }

    // The supplied request-object should be passed through
    if (options.request) {
      this.options.request = options.request;
    }

    const ignoreBaseNameSpaces = options ? options.ignoreBaseNameSpaces : null;
    if (ignoreBaseNameSpaces !== null && typeof ignoreBaseNameSpaces !== 'undefined') {
      this.options.ignoreBaseNameSpaces = ignoreBaseNameSpaces;
    } else {
      this.options.ignoreBaseNameSpaces = this.ignoreBaseNameSpaces;
    }

    // Works only in client
    this.options.forceSoap12Headers = options.forceSoap12Headers;
    this.options.customDeserializer = options.customDeserializer;
    this.options.forceUseSchemaXmlns = options.forceUseSchemaXmlns;

    if (options.overrideElementKey !== undefined) {
      this.options.overrideElementKey = options.overrideElementKey;
    }
    if (options.overrideRootElement !== undefined) {
      this.options.overrideRootElement = options.overrideRootElement;
    }

    this.options.useEmptyTag = !!options.useEmptyTag;
  }

  private _processNextInclude(includes: elements.IInclude[], callback) {
    const include = includes.shift();

    if (!include) {
      return callback();
    }

    let includePath: string;
    if (!/^https?:/i.test(this.uri) && !/^https?:/i.test(include.location)) {
      const isFixed = this.options.wsdl_options !== undefined && Object.prototype.hasOwnProperty.call(this.options.wsdl_options, 'fixedPath') ? this.options.wsdl_options.fixedPath : false;
      if (isFixed) {
        includePath = path.resolve(path.dirname(this.uri), path.parse(include.location).base);
      } else {
        includePath = path.resolve(path.dirname(this.uri), include.location);
      }
    } else {
      if (/^https?:/i.test(include.location)) {
        includePath = include.location;
      } else {
        try {
          includePath = new URL(include.location, this.uri || '').toString();
        } catch {
          includePath = include.location;
        }
      }
    }

    const options = Object.assign({}, this.options);
    // follow supplied ignoredNamespaces option
    options.ignoredNamespaces = this._originalIgnoredNamespaces || this.options.ignoredNamespaces;
    options.WSDL_CACHE = this.WSDL_CACHE;

    if (this.options.wsdl_options !== undefined && typeof this.options.wsdl_options.overrideImportLocation === 'function') {
      try {
        includePath = this.options.wsdl_options.overrideImportLocation(includePath, this.uri, include.location, options);
      } catch (e) {
        return callback(e);
      }

      options.wsdl_options = this._protectImportRedirects(options.wsdl_options, this.options.wsdl_options.overrideImportLocation, options);
    }

    open_wsdl_recursive(includePath, options, (err, wsdl) => {
      if (err) {
        return callback(err);
      }

      this._includesWsdl.push(wsdl);

      if (wsdl.definitions instanceof elements.DefinitionsElement) {
        mergeWith(this.definitions, wsdl.definitions, (a, b) => {
          return a instanceof elements.SchemaElement ? a.merge(b) : undefined;
        });
      } else {
        return callback(new Error('wsdl.defintions is not an instance of elements.DefinitionsElement'));
      }

      this._processNextInclude(includes, (err) => {
        callback(err);
      });
    });
  }

  private _setRedirectLocation(redirectOptions: Record<string, any>, location: string): void {
    const redirectUrl = new URL(location, redirectOptions.href);
    if (redirectUrl.protocol !== 'http:' && redirectUrl.protocol !== 'https:') {
      throw new Error(`Redirected WSDL import must use HTTP or HTTPS: ${redirectUrl.href}`);
    }

    Object.assign(redirectOptions, {
      auth: redirectUrl.username ? `${decodeURIComponent(redirectUrl.username)}:${decodeURIComponent(redirectUrl.password)}` : undefined,
      host: redirectUrl.host,
      hostname: redirectUrl.hostname.startsWith('[') ? redirectUrl.hostname.slice(1, -1) : redirectUrl.hostname,
      href: redirectUrl.href,
      path: redirectUrl.pathname + redirectUrl.search,
      pathname: redirectUrl.pathname,
      port: redirectUrl.port ? Number(redirectUrl.port) : '',
      protocol: redirectUrl.protocol,
      query: null,
      search: redirectUrl.search,
    });
  }

  private _protectImportRedirects(wsdlOptions: Record<string, any>, overrideImportLocation: (location: string, parent: string, include: string, options: IOptions) => string, options: IOptions): Record<string, any> {
    const protectedOptions: any = Object.assign({}, wsdlOptions);
    const existingPolicy = protectedOptions[IMPORT_REDIRECT_POLICY];
    const existingBeforeRedirect = existingPolicy ? existingPolicy.beforeRedirect : protectedOptions.beforeRedirect;

    protectedOptions[IMPORT_REDIRECT_POLICY] = { beforeRedirect: existingBeforeRedirect };
    protectedOptions.beforeRedirect = (redirectOptions, responseDetails, requestDetails) => {
      const locationHeader = Object.keys(responseDetails.headers || {}).find((header) => header.toLowerCase() === 'location');
      const suppliedLocation = locationHeader ? responseDetails.headers[locationHeader] : redirectOptions.href;
      const requestedLocation = overrideImportLocation(redirectOptions.href, requestDetails.url, suppliedLocation, options);

      if (typeof requestedLocation !== 'string') {
        throw new Error('overrideImportLocation must return a string for redirected WSDL imports');
      }

      const previousOrigin = new URL(requestDetails.url).origin;
      const redirectedLocation = new URL(requestedLocation, redirectOptions.href);
      if (redirectedLocation.origin !== previousOrigin) {
        redirectOptions.auth = undefined;
        for (const header of Object.keys(redirectOptions.headers || {})) {
          if (/^(authorization|cookie|proxy-authorization)$/i.test(header)) {
            delete redirectOptions.headers[header];
          }
        }
      }

      if (redirectedLocation.href !== redirectOptions.href) {
        this._setRedirectLocation(redirectOptions, redirectedLocation.href);
      }

      if (typeof existingBeforeRedirect === 'function') {
        existingBeforeRedirect(redirectOptions, responseDetails, requestDetails);
      }
    };

    return protectedOptions;
  }

  private _parse(xml): elements.DefinitionsElement {
    const p = sax.parser(true, null);
    const stack: elements.Element[] = [];
    let root: elements.DefinitionsElement = null;
    let types: elements.TypesElement = null;
    let schema: elements.SchemaElement = null;
    let schemaAttrs = null;
    const options = this.options;

    p.onopentag = (node) => {
      const nsName = node.name;
      const attrs = node.attributes;

      const top = stack[stack.length - 1];
      const name = splitQName(nsName).name;

      if (name === 'schema') {
        schemaAttrs = attrs;
      }
      if (top) {
        try {
          top.startElement(stack, nsName, attrs, options, schemaAttrs);
        } catch (e) {
          if (this.options.strict) {
            throw e;
          } else {
            stack.push(new elements.Element(nsName, attrs, options, schemaAttrs));
          }
        }
      } else {
        if (name === 'definitions') {
          root = new elements.DefinitionsElement(nsName, attrs, options);
          stack.push(root);
        } else if (name === 'schema') {
          // Shim a structure in here to allow the proper objects to be created when merging back.
          root = new elements.DefinitionsElement('definitions', {}, {});
          types = new elements.TypesElement('types', {}, {});
          schema = new elements.SchemaElement(nsName, attrs, options);
          types.addChild(schema);
          root.addChild(types);
          stack.push(schema);
        } else if (name === 'html') {
          throw new Error(`Root element of WSDL was <html>. This is likely an authentication issue.`);
        } else {
          throw new Error('Unexpected root element of WSDL or include');
        }
      }
    };

    p.onclosetag = (name) => {
      const top = stack[stack.length - 1];
      assert(top, 'Unmatched close tag: ' + name);

      top.endElement(stack, name);
    };

    p.write(xml).close();

    return root;
  }

  private _fromXML(xml: string): void {
    this.definitions = this._parse(xml);
    this.definitions.descriptions = {
      types: createNullObject(),
      elements: createNullObject(),
    };
    this.xml = xml;
  }

  //eslint-disable-next-line @typescript-eslint/no-unused-vars
  private _fromServices(services): void {}

  private _xmlnsMap(): string {
    const xmlns = this.definitions.xmlns;
    let str = '';
    for (const alias in xmlns) {
      if (alias === '' || alias === TNS_PREFIX) {
        continue;
      }
      const ns = xmlns[alias];
      switch (ns) {
        case 'http://xml.apache.org/xml-soap': // apachesoap
        case 'http://schemas.xmlsoap.org/wsdl/': // wsdl
        case 'http://schemas.xmlsoap.org/wsdl/soap/': // wsdlsoap
        case 'http://schemas.xmlsoap.org/wsdl/soap12/': // wsdlsoap12
        case 'http://schemas.xmlsoap.org/soap/encoding/': // soapenc
        case 'http://www.w3.org/2001/XMLSchema': // xsd
          continue;
      }
      if (~ns.indexOf('http://schemas.xmlsoap.org/')) {
        continue;
      }
      if (~ns.indexOf('http://www.w3.org/')) {
        continue;
      }
      if (~ns.indexOf('http://xml.apache.org/')) {
        continue;
      }
      str += ' xmlns:' + alias + '="' + ns + '"';
    }
    return str;
  }

  private _orderIndexCache: WeakMap<any, Map<string, number>> = new WeakMap();

  private _getOrderIndexFor(schemaObject: any, schema: any): Map<string, number> {
    if (!schemaObject || !schema) return new Map();
    const cached = this._orderIndexCache.get(schemaObject);
    if (cached) return cached;

    let pos = 0;
    const index = new Map<string, number>();

    const assign = (local: string) => {
      if (local && !index.has(local)) index.set(local, pos++);
    };

    const getLocalFromElement = (el: any): string | null => {
      if (el.$name) return el.$name;
      if (el.$ref) return splitQName(el.$ref).name;
      return null;
    };

    const firstGroup = (node: any): any => {
      if (!node || !Array.isArray(node.children)) return null;
      for (const ch of node.children) {
        if (ch && (ch.name === 'sequence' || ch.name === 'choice' || ch.name === 'all' || ch.name === 'group')) {
          return ch;
        }

        if (ch && (ch.name === 'complexContent' || ch.name === 'simpleContent' || ch.name === 'extension' || ch.name === 'restriction')) {
          const g = firstGroup(ch);
          if (g) return g;
        }
      }
      return null;
    };

    const resolveTypeNode = (qname: string, context: any = schema, contextNamespace?: string): any => {
      if (!qname) return null;
      const q = splitQName(qname);
      let ns;

      if (q.prefix === TNS_PREFIX) {
        ns = (context && (context.$targetNamespace || context.targetNamespace)) || contextNamespace || (schema && (schema.$targetNamespace || schema.targetNamespace));
      } else {
        ns =
          (context && context.xmlns && context.xmlns[q.prefix]) ||
          (context && context.schemaXmlns && context.schemaXmlns[q.prefix]) ||
          (schema && schema.xmlns && schema.xmlns[q.prefix]) ||
          (this.definitions.xmlns && this.definitions.xmlns[q.prefix]);
      }

      if (!ns || !this.definitions.schemas || !this.definitions.schemas[ns]) {
        return null;
      }
      const targetSchema = this.definitions.schemas[ns];
      return targetSchema.complexTypes[q.name] || targetSchema.types[q.name] || targetSchema.elements[q.name] || null;
    };

    const walkBaseSequence = (node: any, seen = new Set<any>(), contextNamespace?: string): void => {
      if (!node || seen.has(node)) return;
      seen.add(node);

      contextNamespace = contextNamespace || node.$targetNamespace || node.targetNamespace;

      if (node.name === 'extension' && node.$base) {
        const baseQName = splitQName(node.$base);
        const baseNamespace = baseQName.prefix === TNS_PREFIX ? contextNamespace : (node.xmlns && node.xmlns[baseQName.prefix]) || (node.schemaXmlns && node.schemaXmlns[baseQName.prefix]) || contextNamespace;
        const baseType = resolveTypeNode(node.$base, node, contextNamespace);
        if (baseType) {
          walkBaseSequence(baseType, seen, baseType.$targetNamespace || baseType.targetNamespace || baseNamespace);
          walkGroup(firstGroup(baseType));
        }
      }

      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          walkBaseSequence(child, seen, contextNamespace);
        }
      }
    };

    const resolveGroupCompositor = (grp: any): any => {
      if (!grp) return null;
      if (grp.$ref) {
        const q = splitQName(grp.$ref);
        const ns =
          (schema && schema.xmlns && schema.xmlns[q.prefix]) ||
          (schema && schema.schemaXmlns && schema.schemaXmlns[q.prefix]) ||
          (this.definitions.xmlns && this.definitions.xmlns[q.prefix]) ||
          (this.definitions.xmlns && this.definitions.xmlns[q.prefix]);

        const targetSchema = ns && this.definitions.schemas && this.definitions.schemas[ns];
        const gdef = (targetSchema && targetSchema.groups && targetSchema.groups[q.name]) || (schema && schema.groups && schema.groups[q.name]);

        if (gdef && Array.isArray(gdef.children)) {
          return firstGroup(gdef) || null;
        }
        return null;
      }
      return firstGroup(grp);
    };

    const walkGroup = (node: any) => {
      if (!node) return;
      switch (node.name) {
        case 'sequence':
          for (const child of node.children || []) {
            if (!child) continue;
            if (child.name === 'element') {
              const nm = getLocalFromElement(child);
              if (nm) assign(nm);
            } else if (child.name === 'group') {
              const comp = resolveGroupCompositor(child);
              walkGroup(comp);
            } else if (child.name === 'choice') {
              const snapshotPos = pos;
              const names = collectChoiceAlternatives(child);
              for (const name of names) {
                if (!index.has(name)) index.set(name, snapshotPos);
              }
              pos = snapshotPos + 1;
            } else if (child.name === 'sequence') {
              walkGroup(child);
            }
            // skip any's here
          }
          break;

        case 'choice': {
          const names = collectChoiceAlternatives(node);
          const snapshotPos = pos;
          for (const name of names) {
            if (!index.has(name)) index.set(name, snapshotPos);
          }
          pos = snapshotPos + 1;
          break;
        }

        case 'group':
          walkGroup(resolveGroupCompositor(node));
          break;

        case 'all':
        default:
          break;
      }
    };

    const collectChoiceAlternatives = (choice: any): string[] => {
      const out: string[] = [];

      const visit = (n: any) => {
        if (!n) return;

        if (n.name === 'element') {
          const nm = getLocalFromElement(n);
          if (nm) {
            out.push(nm);
          }
        } else if (n.name === 'group') {
          const comp = resolveGroupCompositor(n);
          visit(comp);
        } else if (n.name === 'sequence' || n.name === 'choice') {
          for (const child of n.children || []) visit(child);
        }
      };
      for (const child of choice.children || []) visit(child);
      return out;
    };

    walkBaseSequence(schemaObject);
    walkGroup(firstGroup(schemaObject));

    this._orderIndexCache.set(schemaObject, index);

    return index;
  }

  private _orderElementKeys(obj: any, schemaObject: any, schema: any): string[] {
    const keys: { key: string; idx: number; local: string }[] = [];

    let i = 0;

    for (const k of Object.keys(obj)) {
      if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;

      if (k === this.options.attributesKey || k === this.options.xmlKey || k === this.options.valueKey) continue;

      const local = splitQName(k).name;

      keys.push({ key: k, idx: i++, local });
    }

    const orderIndex = this._getOrderIndexFor(schemaObject, schema);
    if (!orderIndex.size) {
      return keys.map((k) => k.key);
    }

    keys.sort((a, b) => {
      const ai = orderIndex.has(a.local) ? (orderIndex.get(a.local) as number) : Number.POSITIVE_INFINITY;
      const bi = orderIndex.has(b.local) ? (orderIndex.get(b.local) as number) : Number.POSITIVE_INFINITY;
      if (ai !== bi) return ai - bi;
      return a.idx - b.idx;
    });

    return keys.map((k) => k.key);
  }

  private _addSpecialKeys(obj: any, keys: string[]) {
    const attrsKey = this.options.attributesKey;
    const xmlKey = this.options.xmlKey;
    const valueKey = this.options.valueKey;

    const frontSpecials = [];
    if (Object.prototype.hasOwnProperty.call(obj, attrsKey)) {
      frontSpecials.push(attrsKey);
    }

    const tailSpecials = [];
    for (const k of Object.keys(obj)) {
      if (k === xmlKey || k === valueKey) tailSpecials.push(k);
    }

    return [...frontSpecials, ...keys, ...tailSpecials];
  }
}

type WSDLCallback = (error: any, result?: WSDL) => any;

/*
 * Have another function to load previous WSDLs as we
 * don't want this to be invoked externally (expect for tests)
 * This will attempt to fix circular dependencies with XSD files,
 * Given
 * - file.wsdl
 *   - xs:import namespace="A" schemaLocation: A.xsd
 * - A.xsd
 *   - xs:import namespace="B" schemaLocation: B.xsd
 * - B.xsd
 *   - xs:import namespace="A" schemaLocation: A.xsd
 * file.wsdl will start loading, import A, then A will import B, which will then import A
 * Because A has already started to load previously it will be returned right away and
 * have an internal circular reference
 * B would then complete loading, then A, then file.wsdl
 * By the time file A starts processing its includes its definitions will be already loaded,
 * this is the only thing that B will depend on when "opening" A
 */
function open_wsdl_recursive(uri: any, callback: WSDLCallback);
function open_wsdl_recursive(uri: any, options: IOptions, callback: WSDLCallback);
function open_wsdl_recursive(uri: any, p2: WSDLCallback | IOptions, p3?: WSDLCallback) {
  let options: IOptions;
  let callback: WSDLCallback;

  if (typeof p2 === 'function') {
    options = {};
    callback = p2;
  } else {
    options = p2;
    callback = p3;
  }

  const fromCache = options.WSDL_CACHE[uri];

  if (fromCache) {
    return callback.call(fromCache, null, fromCache);
  }

  return open_wsdl(uri, options, callback);
}

/**
 * Lets `overrideImportLocation` reject redirects of the root WSDL by throwing an error.
 * The root WSDL is not an import, so the location that the function returns is not used.
 */
function protectRootRedirects(options: IOptions): IOptions['wsdl_options'] {
  const wsdlOptions: any = options.wsdl_options;
  // Imports already have their own redirect policy
  if (typeof wsdlOptions?.overrideImportLocation !== 'function' || wsdlOptions[IMPORT_REDIRECT_POLICY]) {
    return wsdlOptions;
  }

  const existingBeforeRedirect = wsdlOptions.beforeRedirect;
  return Object.assign({}, wsdlOptions, {
    beforeRedirect: (redirectOptions, responseDetails, requestDetails) => {
      const suppliedLocation = responseDetails.headers?.location ?? redirectOptions.href;
      wsdlOptions.overrideImportLocation(redirectOptions.href, requestDetails.url, suppliedLocation, options);

      if (typeof existingBeforeRedirect === 'function') {
        existingBeforeRedirect(redirectOptions, responseDetails, requestDetails);
      }
    },
  });
}

export function open_wsdl(uri: any, callback: WSDLCallback);
export function open_wsdl(uri: any, options: IOptions, callback: WSDLCallback);
export function open_wsdl(uri: any, p2: WSDLCallback | IOptions, p3?: WSDLCallback) {
  let options: IOptions;
  let callback: WSDLCallback;
  if (typeof p2 === 'function') {
    options = {};
    callback = p2;
  } else if (typeof p3 === 'function') {
    options = p2;
    callback = p3;
  }

  // initialize cache when calling open_wsdl directly
  const WSDL_CACHE = options.WSDL_CACHE || {};
  const request_headers = options.wsdl_headers;
  const request_options = protectRootRedirects(options);

  let wsdl: WSDL;
  if (/^<\?xml[^>]*?>/i.test(uri)) {
    wsdl = new WSDL(uri, uri, options);
    WSDL_CACHE[uri] = wsdl;
    wsdl.WSDL_CACHE = WSDL_CACHE;
    wsdl.onReady(callback);
  } else if (!/^https?:/i.test(uri)) {
    debug('Reading file: %s', uri);
    fs.readFile(uri, 'utf8', (err, definition) => {
      if (err) {
        callback(err);
      } else {
        wsdl = new WSDL(definition, uri, options);
        WSDL_CACHE[uri] = wsdl;
        wsdl.WSDL_CACHE = WSDL_CACHE;
        wsdl.onReady(callback);
      }
    });
  } else {
    debug('Reading url: %s', uri);
    const httpClient = options.httpClient || new HttpClient(options);
    httpClient.request(
      uri,
      null /* options */,
      (err, response, definition) => {
        if (err) {
          callback(err);
        } else if (response && response.status === 200) {
          wsdl = new WSDL(definition, uri, options);
          WSDL_CACHE[uri] = wsdl;
          wsdl.WSDL_CACHE = WSDL_CACHE;
          wsdl.onReady(callback);
        } else {
          callback(new Error('Invalid WSDL URL: ' + uri + '\n\n\r Code: ' + response.status + '\n\n\r Response Body: ' + response.data));
        }
      },
      request_headers,
      request_options,
    );
  }

  return wsdl;
}
