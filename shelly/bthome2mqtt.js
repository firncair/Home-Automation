/**
 * @title BLE sensor gateway to MQTT with Home Assistant Autodiscovery
 * @description BLE passive mode scanner for non-battery operated Gen2 devices.
 *   Decodes Xiaomi/Mijia, ATC1441, ATC/pvvx custom and unencrypted BTHome v2
 *   advertisements and publishes the values as JSON to the MQTT broker
 *   (<mqtt_topic><mac>/<sensor|telemetry|status|name>), rounded to two
 *   decimal places. Button presses are additionally published as
 *   {"event_type": "press", ...} on <mqtt_topic><mac>/button (or button1..n).
 *   Home Assistant MQTT Autodiscovery is sent once per device for:
 *   - sensors: temperature, dewpoint, humidity, pressure, illuminance, battery,
 *     CO2, voltage, RSSI
 *   - binary sensors: door, window, garage door, motion, light, lock,
 *     gas, CO, heat, cold, moisture warning, battery charging, battery OK
 *   - event: button, one entity per button on multi-button devices
 *     (press, double/triple press, long press, hold, ...;
 *     requires Home Assistant 2023.8 or newer)
 *   Other BTHome values (moisture, rotation, dimmer, ...) are published
 *   via MQTT but not auto-discovered.
 *   (Requires firmware version 0.12.0-beta1 or newer)
 * @status production
 * @link Based on https://github.com/ALLTERCO/shelly-script-examples/blob/main/ble/ble-pasv-mqtt-gw.shelly.js
 */

let CONFIG = {
  mqtt_topic: "blegateway/",
  // if mqtt_src is defined, there will be a src field with this value in every mqtt message to identify the shelly which created this message. ie. "shelly-123456"
  mqtt_src: null,
  discovery_topic: "homeassistant/",
  // log decoded data and discovery publishes to the script console
  debug: false,
};
const SCAN_PARAM_WANT = { duration_ms: BLE.Scanner.INFINITE_SCAN, active: false }

// BTHome v2 data types
const uint8 = 0;
const int8 = 1;
const uint16 = 2;
const int16 = 3;
const uint24 = 4;
const int24 = 5;
const dimmert = 6;

function getByteSize(type) {
  if (type === uint8 || type === int8) return 1;
  if (type === uint16 || type === int16 || type === dimmert) return 2;
  if (type === uint24 || type === int24) return 3;
  return 255;
}

// BTHome v2 object IDs: n = name, t = type, f = factor
const BTH = {};
BTH[0x00] = { n: "pid", t: uint8 };
BTH[0x01] = { n: "battery", t: uint8 };
BTH[0x02] = { n: "temperature", t: int16, f: 0.01 };
BTH[0x03] = { n: "humidity", t: uint16, f: 0.01 };
BTH[0x04] = { n: "pressure", t: uint24, f: 0.01 };
BTH[0x05] = { n: "illuminance", t: uint24, f: 0.01 };
BTH[0x08] = { n: "dewpoint", t: int16, f: 0.01 };
BTH[0x0c] = { n: "voltage", t: uint16, f: 0.001 };
BTH[0x12] = { n: "co2", t: uint16 };
BTH[0x14] = { n: "moisture", t: uint16, f: 0.01 };
BTH[0x15] = { n: "battery_ok", t: uint8 };
BTH[0x16] = { n: "battery_charging", t: uint8 };
BTH[0x17] = { n: "co", t: uint8 };
BTH[0x18] = { n: "cold", t: uint8 };
BTH[0x1a] = { n: "door", t: uint8 };
BTH[0x1b] = { n: "garage_door", t: uint8 };
BTH[0x1c] = { n: "gas", t: uint8 };
BTH[0x1d] = { n: "heat", t: uint8 };
BTH[0x1e] = { n: "light", t: uint8 };
BTH[0x1f] = { n: "lock", t: uint8 };
BTH[0x20] = { n: "moisture_warn", t: uint8 };
BTH[0x21] = { n: "motion", t: uint8 };
BTH[0x2d] = { n: "window", t: uint8 };
BTH[0x2e] = { n: "humidity", t: uint8 };
BTH[0x2f] = { n: "moisture", t: uint8 };
BTH[0x3a] = { n: "button", t: uint8 };
BTH[0x3c] = { n: "dimmer", t: dimmert };
BTH[0x3f] = { n: "rotation", t: int16, f: 0.1 };
BTH[0x45] = { n: "temperature", t: int16, f: 0.1 };
BTH[0x4a] = { n: "voltage", t: uint16, f: 0.1 };

let discovered = [];

// last BTHome packet id per device; BLE devices repeat each advertisement
// several times, packets with an unchanged pid are dropped
let lastpid = {};

//format is subset of https://docs.python.org/3/library/struct.html
let packedStruct = {
  buffer: '',
  setBuffer: function(buffer) {
    this.buffer = buffer;
  },
  utoi: function(u16) {
    return (u16 & 0x8000) ? u16 - 0x10000 : u16;
  },
  getUInt8: function() {
    return this.buffer.at(0)
  },
  getInt8: function() {
    let int = this.getUInt8();
    if(int & 0x80) int = int - 0x100;
    return int;
  },
  getUInt16LE: function() {
    return 0xffff & (this.buffer.at(1) << 8 | this.buffer.at(0));
  },
  getInt16LE: function() {
    return this.utoi(this.getUInt16LE());
  },
  getUInt16BE: function() {
    return 0xffff & (this.buffer.at(0) << 8 | this.buffer.at(1));
  },
  getInt16BE: function() {
    return this.utoi(this.getUInt16BE(this.buffer));
  },
  getUInt24LE: function() {
    return 0xffffff & (this.buffer.at(2) << 16 | this.buffer.at(1) << 8 | this.buffer.at(0));
  },
  getInt24LE: function() {
    return this.utoi(this.getUInt24LE());
  },
  getUInt24BE: function() {
    return 0xffffff & (this.buffer.at(0) << 16 | this.buffer.at(1) << 8 | this.buffer.at(2));
  },
  getInt24BE: function() {
    return this.utoi(this.getUInt24BE(this.buffer));
  },
  unpack: function(fmt, keyArr) {
    let b = '<>!';
    let le = fmt[0] === '<';
    if(b.indexOf(fmt[0]) >= 0) {
      fmt = fmt.slice(1);
    }
    let pos = 0;
    let jmp;
    let bufFn;
    let res = {};
    while(pos<fmt.length && pos<keyArr.length && this.buffer.length > 0) {
      jmp = 0;
      bufFn = null;
      if(fmt[pos] === 'b' || fmt[pos] === 'B') jmp = 1;
      if(fmt[pos] === 'h' || fmt[pos] === 'H') jmp = 2;
      if(fmt[pos] === 'i' || fmt[pos] === 'I') jmp = 3;
      if(fmt[pos] === '4') jmp = 4; //just skip for now
      if(fmt[pos] === '6') jmp = 6; //just skip for now

      if(fmt[pos] === 'b') {
        res[keyArr[pos]] = this.getInt8();
      }
      else if(fmt[pos] === 'B') {
        res[keyArr[pos]] = this.getUInt8();
      }
      else if(fmt[pos] === 'h') {
        res[keyArr[pos]] = le ? this.getInt16LE() : this.getInt16BE();
      }
      else if(fmt[pos] === 'H') {
        res[keyArr[pos]] = le ? this.getUInt16LE() : this.getUInt16BE();
      }
      else if(fmt[pos] === 'i') {
        res[keyArr[pos]] = le ? this.getInt24LE() : this.getInt24BE();
      }
      else if(fmt[pos] === 'I') {
        res[keyArr[pos]] = le ? this.getUInt24LE() : this.getUInt24BE();
      }
      this.buffer = this.buffer.slice(jmp);
      pos++;
    }
    return res;
  }
};

// functions for decoding and unpacking the service data from Shelly BLU devices
const BTHomeDecoder = {
  utoi: function (num, bitsz) {
    const mask = 1 << (bitsz - 1);
    return num & mask ? num - (1 << bitsz) : num;
  },
  getUInt8: function (buffer) {
    return buffer.at(0);
  },
  getDimmer: function (buffer) {
    return {"dimmer": buffer.at(0), "dimmersteps": buffer.at(1)};
  },
  getInt8: function (buffer) {
    return this.utoi(this.getUInt8(buffer), 8);
  },
  getUInt16LE: function (buffer) {
    return 0xffff & ((buffer.at(1) << 8) | buffer.at(0));
  },
  getInt16LE: function (buffer) {
    return this.utoi(this.getUInt16LE(buffer), 16);
  },
  getUInt24LE: function (buffer) {
    return (
      0x00ffffff & ((buffer.at(2) << 16) | (buffer.at(1) << 8) | buffer.at(0))
    );
  },
  getInt24LE: function (buffer) {
    return this.utoi(this.getUInt24LE(buffer), 24);
  },
  getBufValue: function (type, buffer) {
    if (buffer.length < getByteSize(type)) return null;
    let res = null;
    if (type === uint8) res = this.getUInt8(buffer);
    if (type === int8) res = this.getInt8(buffer);
    if (type === uint16) res = this.getUInt16LE(buffer);
    if (type === int16) res = this.getInt16LE(buffer);
    if (type === uint24) res = this.getUInt24LE(buffer);
    if (type === int24) res = this.getInt24LE(buffer);
    if (type === dimmert) res = this.getDimmer(buffer);
    return res;
  },

  // Unpacks the service data buffer from a Shelly BLU device
  unpack: function (buffer) {
    //beacons might not provide BTH service data
    if (typeof buffer !== "string" || buffer.length === 0) return null;
    let result = {};
    let _dib = buffer.at(0);
    result["encryption"] = _dib & 0x1 ? true : false;
    result["BTHome_version"] = _dib >> 5;
    if (result["BTHome_version"] !== 2) return null;
    //can not handle encrypted data
    if (result["encryption"]) return result;
    buffer = buffer.slice(1);

    let _bth;
    let _value;
    while (buffer.length > 0) {
      _bth = BTH[buffer.at(0)];
      if (typeof _bth === "undefined") {
        console.log("BTH: Unknown type 0x" + buffer.at(0).toString(16));
        break;
      }
      buffer = buffer.slice(1);
      _value = this.getBufValue(_bth.t, buffer);

      if (_value === null) break;

      //handle dimmer special case
      if (typeof _value === "object" && _bth.t === dimmert) {
        result["dimmersteps"] = _value["dimmersteps"];
        _value = _value["dimmer"];
      }
      if (typeof _bth.f !== "undefined") _value = _value * _bth.f;

      if (typeof result[_bth.n] === "undefined") {
        result[_bth.n] = _value;
      }
      else {
        if (Array.isArray(result[_bth.n])) {
          result[_bth.n].push(_value);
        }
        else {
          result[_bth.n] = [
            result[_bth.n],
            _value
          ];
        }
      }

      buffer = buffer.slice(getByteSize(_bth.t));
    }
    return result;
  },
};

function gettopicname(resarray) {
         let resstr = "";
         let rlen = Object.keys(resarray).length;
         if (rlen>0) {
           if (rlen==1) {
             resstr = Object.keys(resarray)[0];
           } else if (("temperature" in resarray) || ("humidity" in resarray) || ("pressure" in resarray) || ("button" in resarray)) {
             resstr = "sensor";
           } else if ("battery" in resarray) {
             resstr = "telemetry";
           } else {
             resstr = "status";
           }
         }
         return resstr;
}

// BTHome button events (value -> Home Assistant event_type)
const BUTTON_EVENTS = {
  1: "press",
  2: "double_press",
  3: "triple_press",
  4: "long_press",
  5: "long_double_press",
  6: "long_triple_press",
  128: "hold_press",
};

// all event types for Home Assistant (keep in sync with BUTTON_EVENTS)
const BUTTON_EVENT_TYPES = ["press", "double_press", "triple_press", "long_press",
  "long_double_press", "long_triple_press", "hold_press"];

// topic for button events: <mqtt_topic><mac>/button or .../button1..n
function buttontopic(address, idx, count) {
  return CONFIG.mqtt_topic + address + "/button" + (count > 1 ? (idx + 1) : "");
}

// BTHome binary sensors: name -> [Home Assistant device_class, inverted]
// inverted: BTHome 1 means "OK", but HA "on" means problem (e.g. battery low)
const BINARY_SENSORS = {
  battery_ok:       ["battery", true],
  battery_charging: ["battery_charging", false],
  co:               ["carbon_monoxide", false],
  cold:             ["cold", false],
  door:             ["door", false],
  garage_door:      ["garage_door", false],
  gas:              ["gas", false],
  heat:             ["heat", false],
  light:            ["light", false],
  lock:             ["lock", false],
  moisture_warn:    ["moisture", false],
  motion:           ["motion", false],
  window:           ["window", false],
};

// readable entity name, e.g. "battery_ok" -> "Battery ok"
function entityname(param) {
  if (param === "rssi") return "RSSI";
  if (param === "co2") return "CO2";
  if (param === "co") return "CO";
  let n = param.split("_").join(" ");
  return n.slice(0, 1).toUpperCase() + n.slice(1);
}

// JSON.stringify() on the Shelly abbreviates nested values as "..." when the
// stack runs low, which makes the discovery payload invalid. Stringifying each
// top-level value separately keeps the recursion shallow.
function tojson(obj) {
  let keys = Object.keys(obj);
  let out = "{";
  for (let i = 0; i < keys.length; i++) {
    out += (i > 0 ? "," : "") + JSON.stringify(keys[i]) + ":" + JSON.stringify(obj[keys[i]]);
  }
  return out + "}";
}

// common part of every discovery payload, built fresh for each entity
function basepayload(address, topname, topic, id, name) {
  return {
    device: { name: address + " " + topname, identifiers: [address] },
    name: name,
    stat_t: topic,
    uniq_id: address + "-" + id,
  };
}

function autodiscovery(address, topname, topic, jsonstr) {
         let adstr = [ ];
         let params = Object.keys(jsonstr);
         let subt = "";
         for (let i = 0; i<params.length; i++) {
           subt = "";
           let pload = basepayload(address, topname, topic, params[i], entityname(params[i]));
           let bin = BINARY_SENSORS[params[i]];
           if (typeof bin !== "undefined") {
                pload["dev_cla"] = bin[0];
                pload["value_template"] = "{{ value_json." + params[i] + " }}";
                pload["pl_on"] = bin[1] ? "0" : "1";
                pload["pl_off"] = bin[1] ? "1" : "0";
                adstr.push( [ CONFIG.discovery_topic + "binary_sensor/" + address + "/" + params[i] + "/config", tojson(pload) ] );
                continue;
           }
           if (params[i] == "button") {
                // one event entity per button; devices with several buttons
                // (e.g. 4-button remotes) send an array like [0,1,0,0].
                // Events are published by mqttreport() as {"event_type": ...}
                // on their own topic, so no template is needed here.
                let btns = Array.isArray(jsonstr.button) ? jsonstr.button.length : 1;
                for (let b = 0; b < btns; b++) {
                  let id = btns > 1 ? "button" + (b + 1) : "button";
                  let ev = basepayload(address, topname, buttontopic(address, b, btns), id,
                                       btns > 1 ? "Button " + (b + 1) : "Button");
                  ev["dev_cla"] = "button";
                  ev["event_types"] = BUTTON_EVENT_TYPES;
                  adstr.push( [ CONFIG.discovery_topic + "event/" + address + "/" + id + "/config", tojson(ev) ] );
                }
                continue;
           }
           pload["stat_cla"] = "measurement";
           if (params[i] == "temperature") {
                pload["dev_cla"] = params[i];
                pload["unit_of_meas"] = "°C";
                subt = params[i];
           } else if (params[i] == "humidity") {
                pload["dev_cla"] = params[i];
                pload["unit_of_meas"] = "%";
                subt = params[i];
           } else if (params[i] == "battery") {
                pload["dev_cla"] = params[i];
                pload["unit_of_meas"] = "%";
                subt = params[i];
           } else if (params[i] == "illuminance") {
                pload["dev_cla"] = params[i];
                pload["unit_of_meas"] = "lx";
                subt = params[i];
           } else if (params[i] == "pressure") {
                pload["dev_cla"] = "atmospheric_pressure";
                pload["unit_of_meas"] = "hPa";
                subt = pload["dev_cla"];
           } else if (params[i] == "dewpoint") {
                pload["dev_cla"] = "temperature";
                pload["unit_of_meas"] = "°C";
                subt = params[i];
           } else if (params[i] == "co2") {
                pload["dev_cla"] = "carbon_dioxide";
                pload["unit_of_meas"] = "ppm";
                subt = params[i];
           } else if (params[i] == "voltage") {
                pload["dev_cla"] = params[i];
                pload["unit_of_meas"] = "V";
                subt = params[i];
           } else if (params[i] == "rssi") {
                pload["dev_cla"] = "signal_strength";
                pload["entity_category"] = "diagnostic";
                pload["unit_of_meas"] = "dBm";
                subt = "RSSI";
           }
           if (subt != "") {
             pload["value_template"] = "{{ value_json." + params[i] + " }}";
             adstr.push( [ CONFIG.discovery_topic + "sensor/" + address + "/"+subt+"/config", tojson(pload) ] );
           }
         }
         return adstr;
}

function publishdiscovery(args) {
  let adstr = autodiscovery(args[0], args[1], args[2], args[3]);
  for (let i = 0; i<adstr.length; i++) {
    let ok = MQTT.publish(adstr[i][0],adstr[i][1],1,true);
    if (CONFIG.debug) {
      console.log("AD", ok ? "ok" : "FAILED", adstr[i][1].length, "bytes", adstr[i][0]);
      console.log("AD payload", adstr[i][1]);
    }
  }
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

function mqttreport(address, rssi, jsonstr) {
  let addrstr = String(address).split(':').join('');
  let topname = gettopicname(jsonstr);
  let topic = CONFIG.mqtt_topic + addrstr + "/" + topname;
  // round all numeric values to two decimal places
  let keys = Object.keys(jsonstr);
  for (let i = 0; i < keys.length; i++) {
    let v = jsonstr[keys[i]];
    if (typeof v === "number") {
      jsonstr[keys[i]] = round2(v);
    } else if (Array.isArray(v)) {
      for (let j = 0; j < v.length; j++) {
        if (typeof v[j] === "number") v[j] = round2(v[j]);
      }
    }
  }
  jsonstr['rssi'] = rssi;
  if (CONFIG.mqtt_src) {
    jsonstr['src'] = CONFIG.mqtt_src;
  }
  if (discovered.indexOf(addrstr+topname) == -1) {
   discovered.push(addrstr+topname); //mark as discovered
   // build discovery outside the BLE callback: the Shelly's stack is too small
   // for scanCB -> mqttreport -> autodiscovery -> JSON.stringify
   Timer.set(10, false, publishdiscovery, [addrstr, topname, topic, jsonstr]);
  } // end AD
  MQTT.publish(topic,JSON.stringify(jsonstr),0,false);
  if (CONFIG.debug) console.log(topic, JSON.stringify(jsonstr));

  // button presses as Home Assistant events, one topic per button
  if (typeof jsonstr.button !== "undefined") {
    let btns = Array.isArray(jsonstr.button) ? jsonstr.button : [jsonstr.button];
    for (let b = 0; b < btns.length; b++) {
      let evtype = BUTTON_EVENTS[btns[b]];
      if (typeof evtype === "undefined") continue;
      let btopic = buttontopic(addrstr, b, btns.length);
      MQTT.publish(btopic, JSON.stringify({ event_type: evtype }), 0, false);
      if (CONFIG.debug) console.log(btopic, evtype);
    }
  }
}

function scanCB(ev, res) {
  if (ev !== BLE.Scanner.SCAN_RESULT) return;
   if (res.advData.length < 10) return;
   let prot = "";
   let sc = 0;
   while (sc < 10) { //strip unneeded data
     sc = sc + 1;
     if (res.advData.at(0) > 9) {
       sc = 10;
     } else {
       if (res.advData.length > res.advData.at(0)) {
         res.advData = res.advData.slice( res.advData.at(0)+1 );
       }
     }
   }
   if (res.advData.length < 10) return;
   let hdr = {};
   if (res.advData.at(1) == 0x16) {
    packedStruct.setBuffer(res.advData);
    if ((res.advData.at(2) == 0x1a) && (res.advData.at(3) == 0x18)) { //atc
      if (res.advData.length==17) { //atc1441
       hdr = packedStruct.unpack('>46hBBHB', ['id','mac','temperature','humidity','battery','battery_mv','frame']);
       hdr.temperature = hdr.temperature / 10.0;
       prot =  "atc1441";
      } else if (res.advData.length==19) { //atc custom
       hdr = packedStruct.unpack('<46hHHBBB', ['id','mac','temperature','humidity','battery_mv','battery','frame']);
       hdr.temperature = hdr.temperature * 0.01;
       hdr.humidity = hdr.humidity * 0.01;
       prot = "atc_custom";
      }
    } //end atc
    else if ((res.advData.at(2) == 0x95) && (res.advData.at(3) == 0xfe)) { //xiaomi
      if (res.advData.length < 18) return;
      prot = "xiaomi";
      let ofs = 0;
      if ( (res.advData.at(16) != 0x10) && (res.advData.at(17) == 0x10) ) {
         ofs = 1;
      }
      if ( (res.advData.at(6) == 0x76) && (res.advData.at(7) == 0x05) ) {
        packedStruct.setBuffer(res.advData.slice(17));
        hdr = packedStruct.unpack('<hH', ['temperature','humidity']);
        hdr.temperature = hdr.temperature / 10.0;
        hdr.humidity = hdr.humidity / 10.0;

      } else {
        let dataType = res.advData.at(15 + ofs);
        let dataSize = res.advData.at(17 + ofs);

        if ( (dataType == 4) && (dataSize > 0) ) {
          packedStruct.setBuffer(res.advData.slice(18+ofs));
          hdr = packedStruct.unpack('<h', ['temperature']);
          hdr.temperature = hdr.temperature / 10.0;

        } else if ( (dataType == 6) && (dataSize > 0) ) {
          packedStruct.setBuffer(res.advData.slice(18+ofs));
          hdr = packedStruct.unpack('<H', ['humidity']);
          hdr.humidity = hdr.humidity / 10.0;

        } else if ( (dataType == 7) && (dataSize >= 3) ) {
          packedStruct.setBuffer(res.advData.slice(18+ofs));
          hdr = packedStruct.unpack('<I', ['illuminance']);
          
        } else if ( (dataType == 8) && (dataSize == 1) ) {
          packedStruct.setBuffer(res.advData.slice(18+ofs));
          hdr = packedStruct.unpack('<B', ['moisture']);
        
        } else if ( (dataType == 9) && (dataSize > 0) ) {
          packedStruct.setBuffer(res.advData.slice(18+ofs));
          hdr = packedStruct.unpack('<H', ['soil']);

        } else if ( (dataType == 0xA) && (dataSize > 0) ) {
          hdr = { battery: res.advData.at(18+ofs)};

        } else if ( (dataType == 0xD) && (dataSize > 3) ) {
            packedStruct.setBuffer(res.advData.slice(18+ofs));
            hdr = packedStruct.unpack('<hH', ['temperature','humidity']);
            hdr.temperature = hdr.temperature / 10.0;
            hdr.humidity = hdr.humidity / 10.0;
        }
      }
    } // end xiaomi
    else if ((res.advData.at(2) == 0xd2) && (res.advData.at(3) == 0xfc)) { //bthomev2
         // service data = device info byte + objects, limited to this AD structure's length
         let svc = res.advData.slice(4, res.advData.at(0) + 1);
         if (CONFIG.debug) {
           let hex = "";
           for (let k = 0; k < svc.length; k++) hex += (svc.at(k) < 16 ? "0" : "") + svc.at(k).toString(16) + " ";
           console.log("BTH raw", res.addr, hex);
         }
         let bth = BTHomeDecoder.unpack(svc);
         if (bth !== null && !bth.encryption) {
            delete bth.encryption;
            delete bth.BTHome_version;
            if (typeof bth.pid !== "undefined") {
              if (lastpid[res.addr] === bth.pid) return; // repeated packet
              lastpid[res.addr] = bth.pid;
            }
            prot = 'bthome2';
            hdr = bth;
         }
    } // end bthomev2
   } //0x16
 if (prot != "") { mqttreport(res.addr, res.rssi, hdr); }; // console.log(prot, res.addr, res.rssi, hdr);
}

function init() {
  // get the config of ble component
  const BLEConfig = Shelly.getComponentConfig("ble");

  // exit if the BLE isn't enabled
  if (!BLEConfig.enable) {
    console.log("Error: The Bluetooth is not enabled, please enable it from settings");
    return;
  }

  // check if the scanner is already running
  if (BLE.Scanner.isRunning()) {
    console.log("Info: The BLE gateway is running, the BLE scan configuration is managed by the device");
  }
  else {
    // start the scanner
    const bleScanner = BLE.Scanner.Start(SCAN_PARAM_WANT);

    if (!bleScanner) {
      console.log("Error: Can not start new scanner");
    }
  }

  // subscribe a callback to BLE scanner
  BLE.Scanner.Subscribe(scanCB);
}

init();