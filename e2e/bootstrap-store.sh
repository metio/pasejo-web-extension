#!/bin/sh
# SPDX-FileCopyrightText: The pasejo Authors
# SPDX-License-Identifier: 0BSD

# Writes the pasejo configuration and stores the e2e suite reads into
# DIR and prints the configuration's path. The age key is a fixed
# post-quantum test key that protects no real data; it carries no
# passphrase, so the browser-spawned host decrypts without a prompt.
# typos checks this file, so a replacement key must contain no
# fragment typos reports as a misspelling.
#
# Usage: PASEJO_BIN=/path/to/pasejo e2e/bootstrap-store.sh DIR

set -eu

dir="$1"
mkdir -p "${dir}"
export PASEJO_CONFIG="${dir}/config.toml"
pasejo="${PASEJO_BIN}"
identity="${dir}/identity"
public_key='age1pq1spe9cxveqp3jqrvpadga0u32spgqy24nkv9nspc53209zkc7psgs4gfxvupx33hd5fdhmy7zdgcmwtycx2vyxjds6zkhmufuku7grdas2avktt2uypjypa488r6f77nmthxpdt8s6se6qdce77d4z6qqe9ueyv00wqz5ystzxu6ry3xfynqwgw3ngz4mdspgnjyz8l7jq70ssmawykqxyx9329vj58n32vj4gal8rnyae5f74qtjctfvff2w50w9q9lakdnys4gt52wg862z08y65x42kxp7zpa9xru48j55wr5q92rqagzar7qe2xxvew6uwv0cpq90mcp9e3tsupc45hw4jl4yj7q52sf94a7pt64yshc85j6vvxe8lccsjm4xm3fkvyd59nszjvd44a3xvjzgw066pzcwwrgnw94ase26ax3hs48f2ndatsmq9swp7uqyw65ee5ey0yuc3yrdnxvtv924gtpfyrkske7vgjv5sypm44rlppd9pxjzvknr8tpw7w99tmqs23unzdv5xpgwz4ut89hz54304ynp0vytdsdpxfylkdv2kcnl4s2225re4hx8j7xs2z8jrcp4ngceaucpylkkdq9d9gdtllxwsmacre4gh04jwlm8sj4epyen70q38w7ys25kqg595aa3c3uzv7j9g05er0mqsrej2y3tvgvtxn9err7vxfzu585qs3dcvfme4j5zlhjqy60wsq8xmdpnaj9xkcakvyr8pavgrpvcvf6sp4s3q7tcgflhrma33txewd7gfvkd4tysl0jrhyvvsczd5guad3qv2fjrdwhh2qf6sy5slwhnggu6rude2pzr4k030jwgccz3dec0n56t6yfetjkeynlgvkq0622ypm7xtfc9phh0vmxwrn9dduyckyd25d4rtu4uns3c2u4v659p6s5q904hh9zy3t7vsxq90xay8as8kmqsf5lttxccqw545vcv7nsfcvyckjmrkp2lf3xut4tdp0shny8q99n60gylc4cr2zdykh6fpvhsys4fzhe4sftpxec0ux2qmg43kk4ezp8p5dd6nfegs2qv9ezfwp5xjwpss0zr4s585kxy0f840tlx90del98x2ks97wnh7w2hqw6xyjkmuw0crqqsr23h0gwk0zcj4ngeuxd2qsuhwhsjs50hcpqjvumzuzwgmev703u6pxmkw2y0zumewx5nng44jzr4f99jrujjg7m3rfft3vyay04f8q29tmh4xjkvhvvr42rdczvre3kg5xytwxlmjkq47n9jhgjrmwanyczq4sq3f30gurytxej8v3vcsxzysmpwvjuxrhpp96qu7yzh4yv5cj5ukcemp2nqzp3u94pswty85mjumpfqeyalqr423dszr0lh5xm6exfc7rp5e4dj8lz997r49nlefwdxzytwngd5hhm2fm3hcselu5qq22utxwjh3vst4d3z0gmk60qgwktwa7gu8c2ejry8w5s4xce424pdaeyxklj5z5q259gy3ddvhm90kk9g9ge4f84c4wye40p6k4ctt4r8shav4cawxkt8jhxlnpuu88fv5eg8epq0eg8udxjf86zkmldvze7p59lmwxm6cwyx8spsnw2xx5t8d37g40hqary03wcqmq4gaysee7m9kruuvd2hgwv9f099d3q8z6te28zmsvqep9t4awax4dgsd8ngs3ya3sl20vnn4hrthgfykx049fw8afralqa3p3f8qc0hz6zkz456l9fgx4gee9j82j99j8xkxdnm09x6geqn0lgvsh24x8lt8fd44w0p2p9m7x4pkwtzj2tp5sjstf6rj3nrpgwtpztgrrdmhpqxjfxct2ewa59g3jtsjtjlu2uwlferh4cgxrdrelse2jwfluhu4xf7k9w5pl8vm5nf9gghnsu38qxtrmdsxsaxj4ks'

printf '%s\n' \
  "# public key: ${public_key}" \
  'AGE-SECRET-KEY-PQ-14VZJU60AK7G3LFJC6328Z6ZQEX3MLMDRPFLV0RRVM4U2K6MYVRJSNY4YHC' \
  > "${identity}"
chmod 600 "${identity}"

"${pasejo}" store add --path "${dir}/store" --name test --default
"${pasejo}" store add --path "${dir}/slow-store" --name slow
"${pasejo}" identity add --global --file "${identity}"
"${pasejo}" recipient add --store test --public-key "${public_key}"
"${pasejo}" recipient add --store slow --public-key "${public_key}"

# `test` store: a login with a TOTP entry, a secret kept out of the
# browser, and one that asks before every fill.
printf '%s\n' 'hunter2' 'url: https://example.com' 'login: alice@example.com' \
  | "${pasejo}" secret add --store test alice
"${pasejo}" otp add --store test --secret JBSWY3DPEHPK3PXP alice
printf '%s\n' 'never-filled' 'url: https://example.com' 'login: carol@example.com' \
  'pasejo-fill: never' \
  | "${pasejo}" secret add --store test carol
printf '%s\n' 'confirm-me' 'url: https://confirm.test' 'login: dave@confirm.test' \
  'pasejo-confirm: always' \
  | "${pasejo}" secret add --store test dave

# `slow` store: its pull hook delays a decryption by two seconds, standing
# in for an identity that waits for a security-key touch. The fixture runs
# the host with hook throttling off, so every decryption waits.
printf '%s\n' 'slow-secret' 'url: https://slow.test' 'login: erin@slow.test' \
  | "${pasejo}" secret add --store slow erin
"${pasejo}" hook set --store slow --pull 'sleep 2'

# Fails the bootstrap early when the store does not answer as the suite
# expects.
"${pasejo}" browser query --store test example.com > /dev/null

echo "${PASEJO_CONFIG}"
