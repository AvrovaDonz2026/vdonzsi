#!/usr/bin/env bash
# Disposable same-machine kind fixture for tests/kind-webrtc.e2e.mjs.
# Linux, Debian amd64; stage only the browser runtime and public site, never
# the checkout, user's browser profile, Docker socket or kubeconfig.
set -euo pipefail
cd "$(dirname "$0")"
for cmd in kind docker kubectl node ldd fc-match; do command -v "$cmd" >/dev/null; done
revision=$(node -p "require('./node_modules/playwright-core/browsers.json').browsers.find(b=>b.name==='chromium-headless-shell').revision")
cache=${PLAYWRIGHT_BROWSERS_PATH:-${XDG_CACHE_HOME:-$HOME/.cache}/ms-playwright}
chrome=$cache/chromium_headless_shell-$revision/chrome-headless-shell-linux64
if [[ ! -x $chrome/chrome-headless-shell ]]; then
  echo 'Missing headless shell. Run npx playwright install --with-deps --only-shell chromium in tests/.' >&2
  exit 1
fi
if [[ -z ${VDS_EVIDENCE_PATH:-} ]]; then
  VDS_EVIDENCE_PATH=$(mktemp /tmp/vds-webrtc.XXXXXXXX.json)
fi
export VDS_EVIDENCE_PATH
printf 'WebRTC evidence: %s\n' "$VDS_EVIDENCE_PATH"
work=$(mktemp -d /tmp/vds-kind.XXXXXXXX)
name=vds-${work##*.}
name=${name,,}
export KUBECONFIG=$work/kubeconfig VDS_KIND_CONTEXT=kind-$name VDS_KIND_NAMESPACE=webrtc
cleanup() {
  if [[ -f $KUBECONFIG ]]; then
    kind delete cluster --name "$name" --kubeconfig "$KUBECONFIG" || return 1
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

lab=$work/lab
mkdir -p "$lab"/{bin,lib,fonts,site/tests,node_modules}
cp -a "$chrome" "$lab/chrome"
cp -L "$(command -v node)" "$lab/bin/node"
cp -a node_modules/{playwright,playwright-core,ws} "$lab/node_modules/"
cp -a ../{index.html,styles.css,*.js,vendor} "$lab/site/"
cp chat-harness.mjs static-assets.mjs "$lab/site/tests/"
cp -a /usr/share/alsa "$lab/alsa"
cp -L "$(fc-match -f '%{file}' sans)" "$lab/fonts/"
printf '%s\n' '<fontconfig><dir>/lab/fonts</dir><cachedir>/tmp/fonts</cachedir></fontconfig>' > "$lab/fonts.conf"
# Include libraries loaded at runtime by NSS and Fontconfig; use the image's glibc.
plugins=(/usr/lib/x86_64-linux-gnu/{libfontconfig.so.1,libnssckbi.so,libsoftokn3.so,libfreebl3.so,libfreeblpriv3.so,libnssdbm3.so})
cp -L "${plugins[@]}" "$lab/lib/"
ldd "$lab/bin/node" "$chrome/chrome-headless-shell" "${plugins[@]}" |
  awk '$2=="=>" && $3~/^\// && $3 !~ /\/(libc|libm|libdl|libpthread)\.so\./ {print $3}' |
  sort -u | xargs -r cp -Lt "$lab/lib/"
chmod -R a+rX "$lab"

kind create cluster --name "$name" --kubeconfig "$KUBECONFIG" --wait 120s --config - <<EOF
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  apiServerAddress: "127.0.0.1"
nodes:
- role: control-plane
  image: kindest/node:v1.34.11
  extraMounts:
  - hostPath: $lab
    containerPath: /opt/vds-lab
    readOnly: true
EOF
image=python:3.13-slim
if ! docker image inspect "$image" >/dev/null 2>&1; then docker pull "$image"; fi
kind load docker-image --name "$name" "$image"
k=(kubectl --context "$VDS_KIND_CONTEXT" --namespace "$VDS_KIND_NAMESPACE")
"${k[@]}" create namespace "$VDS_KIND_NAMESPACE"
for role in relay a b c d; do
  "${k[@]}" create -f - <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: vds-$role
spec:
  automountServiceAccountToken: false
  restartPolicy: Never
  containers:
  - name: runner
    image: $image
    imagePullPolicy: Never
    command: [sleep, '1200']
    workingDir: /lab
    env:
    - {name: HOME, value: /tmp}
    - {name: LD_LIBRARY_PATH, value: /lab/lib}
    - {name: FONTCONFIG_FILE, value: /lab/fonts.conf}
    - {name: ALSA_CONFIG_PATH, value: /lab/alsa/alsa.conf}
    volumeMounts:
    - {name: lab, mountPath: /lab, readOnly: true}
    securityContext:
      runAsUser: 1000
      runAsGroup: 1000
      allowPrivilegeEscalation: false
      capabilities: {drop: [ALL]}
  volumes:
  - name: lab
    hostPath: {path: /opt/vds-lab, type: Directory}
EOF
done
"${k[@]}" wait --for=condition=Ready pods --all --timeout=90s
node kind-webrtc.e2e.mjs
