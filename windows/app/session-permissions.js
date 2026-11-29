'use strict';

const scopes = ['view', 'input', 'clipboard', 'files'];

function isFileOnly(permissions) {
  return Array.isArray(permissions) && permissions.length === 1 && permissions[0] === 'files';
}

function isTcpOnly(permissions) {
  return Array.isArray(permissions) && permissions.length === 1 && permissions[0] === 'tcp';
}

function isDataOnly(permissions) {
  return isFileOnly(permissions) || isTcpOnly(permissions);
}

function sessionPermissions(permissions) {
  if (isFileOnly(permissions)) return ['files'];
  if (isTcpOnly(permissions)) return ['tcp'];
  if (!Array.isArray(permissions) || !permissions.includes('view') || permissions.some((scope) => !scopes.includes(scope))) {
    throw Error('连接权限无效。');
  }
  return scopes.filter((scope) => permissions.includes(scope));
}

function hasFileOnlySdp(sdp) {
  if (typeof sdp !== 'string') return false;
  const media = sdp.split(/\r\n|\n|\r/).filter((line) => /^m=/i.test(line.trimStart()));
  if (media.length !== 1) return false;
  const match = /^m=application ([1-9]\d{0,4}) UDP\/DTLS\/SCTP webrtc-datachannel$/.exec(media[0]);
  return !!match && Number(match[1]) <= 65535;
}

module.exports = { isFileOnly, isTcpOnly, isDataOnly, sessionPermissions, hasFileOnlySdp, hasDataOnlySdp: hasFileOnlySdp };
