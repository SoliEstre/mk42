// 데몬에 굳혀 넣은 신뢰 키·주소 — 에이전트 확장 공식 해시 목록(hashList.ts)의 서명 공개 키.
// 개인 키는 운영자 PC에만 있어요. 앱 업데이트 키(build/update-signing*.pub.pem)와 따로라서, 이 키가 새어도 앱 업데이트는 바꿀 수 없어요.
// 파일이 아니라 컴파일된 상수인 까닭: 데몬은 esbuild 묶음(daemon/dist/mk42d.mjs)으로 나가고 개발·시험 때는 소스에서 돌아서
// 어느 쪽도 옆에 .pem 이 없어요. 배열이라 키를 바꿀 때 앱 업데이트로 새 키를 먼저 더해 두고(두 키 모두 받음) 옛 키를 뺄 수 있어요.
// 첫 키는 build/hashlist-signing.pub.pem 과 글자까지 같아야 해요(daemon/test/trustKeys.test.ts가 확인해요).

/** 공식 해시 목록 주소(index.json·index.json.sig·trees/<sha256>.sha256) */
export const HASH_LIST_BASE_URL = 'https://mk42.estre.so/hashes/v1/';

/** 공식 해시 목록 서명 공개 키(Ed25519, SPKI PEM) — 이 가운데 하나로 맞으면 받아요 */
export const HASHLIST_PUBLIC_KEYS: readonly string[] = [
  `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA/HbeW7Ut0h2wv3xp8sknOkaX2tEp9THowGDAnAw9BvM=
-----END PUBLIC KEY-----
`,
];
