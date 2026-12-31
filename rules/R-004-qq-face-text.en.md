<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-004 QQ Official face markup normalization

## Identifier

R-004

## Source

Postmortem `PM-0001` (task 001 delivery and real-device validation gap; private echo returned inbound face markup verbatim).

## Rule

QQ Official delivers stickers as raw text markup of the form `<faceType=...>` (for example `<faceType=4,faceId="",ext="...">`) rather than as a dedicated rich-media segment. Adapter normalization and upstream rendering must parse this markup consistently; every rendering and outbound path must convert or strip face markup before sending a message, and inbound raw markup must never be passed through verbatim into outbound `content`. When other platforms introduce rich-media or emoji fields, normalization must likewise occur at the adapter boundary rather than in individual application paths.

## Gate / Test

Adapter-boundary face parsing and outbound normalization landed in 024 (inbound/outbound unit tests, echo chain regression and cross-module tests); the real-device face echo smoke check remains for the main session; scenario registration will be added by a follow-up task.

## Effective version

0.1.0 (effective immediately; rendering-layer normalization landed in 024, real-device smoke pending).

## Status

active

## References

`docs/postmortems/0001-qq-echo-legacy-gaps.en.md`, `docs/adr/0002-official-qq-adapter.en.md`, `scenarios/README.md`.
