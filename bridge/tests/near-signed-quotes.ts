// Historical 1Click responses for test identities from bridge-portal/test/fixtures.
// The quotes are expired. Never send funds to these addresses.
export const signed = {
  "bitcoin": {
    "quote": {
      "amountIn": "100000",
      "amountInFormatted": "0.001",
      "amountInUsd": "64.598000000000",
      "minAmountIn": "100000",
      "amountOut": "98248",
      "amountOutFormatted": "0.00098248",
      "amountOutUsd": "63.466243040000",
      "minAmountOut": "97265",
      "timeEstimate": 810,
      "refundFee": "1900",
      "withdrawFee": "1500",
      "deadline": "2026-11-19T12:31:37.171Z",
      "timeWhenInactive": "2026-11-19T12:31:37.171Z",
      "depositAddress": "bc1qdc0nal409vtzejwkqjvqe3f0t5wf38dvxtz6d0"
    },
    "quoteRequest": {
      "dry": false,
      "depositMode": "SIMPLE",
      "swapType": "EXACT_INPUT",
      "slippageTolerance": 100,
      "originAsset": "1cs_v1:btc:native:coin",
      "depositType": "ORIGIN_CHAIN",
      "destinationAsset": "1cs_v1:miden:ft:0x3084d3c389ececd15fda9770d18c8a",
      "amount": "100000",
      "refundTo": "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
      "refundType": "ORIGIN_CHAIN",
      "recipient": "mm1aqu8zjdwvcgkeug5a67kpwmnsyv2qgp7",
      "recipientType": "DESTINATION_CHAIN",
      "deadline": "2026-11-16T12:31:37.171Z",
      "confidentiality": "basic",
      "quoteWaitingTimeMs": 1000,
      "insured": false,
      "appFees": [
        {
          "recipient": "2238fd089f1c92b206c218cd16b8676cb98964e0d50f8ab729c6396a81e07805",
          "fee": 20,
          "limitOrderId": null
        }
      ]
    },
    "signature": "ed25519:9K6RUHojqxLV1j4NZ6vGKxv8APPtjKEejcGZoWFQgN3KUvxMiHjm7x2JkTbLZGrEpgAjDjKFMhDorGpRMwPkzmn",
    "timestamp": "2026-11-16T11:31:37.262Z",
    "correlationId": "dd48c5e3-b827-448c-a293-9e6f2d1d614a"
  },
  "solana": {
    "quote": {
      "amountIn": "20000000",
      "amountInFormatted": "20.0",
      "amountInUsd": "19.991480000000",
      "minAmountIn": "20000000",
      "amountOut": "19945968",
      "amountOutFormatted": "19.945968",
      "amountOutUsd": "19.945968000000",
      "minAmountOut": "19746508",
      "timeEstimate": 25,
      "refundFee": "9972",
      "withdrawFee": "10000",
      "deadline": "2026-12-05T11:48:35.844Z",
      "timeWhenInactive": "2026-12-05T11:48:35.844Z",
      "depositAddress": "FtbbLZMfWM9ghs1Z8FuEmnCZdubneK1tQpQskXzHEhXK"
    },
    "quoteRequest": {
      "dry": false,
      "depositMode": "SIMPLE",
      "swapType": "EXACT_INPUT",
      "slippageTolerance": 100,
      "originAsset": "nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near",
      "depositType": "ORIGIN_CHAIN",
      "destinationAsset": "nep141:miden-0xe69e6ca6e39df1b10c1e5399399feb.omft.near",
      "amount": "20000000",
      "refundTo": "GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB",
      "refundType": "ORIGIN_CHAIN",
      "recipient": "mm1aqu8zjdwvcgkeug5a67kpwmnsyv2qgp7",
      "recipientType": "DESTINATION_CHAIN",
      "deadline": "2026-12-02T11:48:35.844Z",
      "confidentiality": "basic",
      "quoteWaitingTimeMs": 0,
      "insured": false,
      "appFees": []
    },
    "signature": "ed25519:5ZSwqJYnQ7Ggvc35XnEEFTu8tV98yeXgcsrQoak9R8kc9DxDo4W8Pik1DU4Z5xiGay7VJqYpGAPZ6sFn29n3fUjF",
    "timestamp": "2026-12-02T11:38:36.938Z",
    "correlationId": "21703fa7-a8cd-4d1d-b828-d9995033b3e4"
  },
  "near": {
    "quote": {
      "amountIn": "20000000",
      "amountInFormatted": "20.0",
      "amountInUsd": "19.991460000000",
      "minAmountIn": "20000000",
      "amountOut": "19945968",
      "amountOutFormatted": "19.945968",
      "amountOutUsd": "19.945968000000",
      "minAmountOut": "19746508",
      "timeEstimate": 25,
      "refundFee": "3852",
      "withdrawFee": "10000",
      "deadline": "2026-12-05T11:51:21.654Z",
      "timeWhenInactive": "2026-12-05T11:51:21.654Z",
      "depositAddress": "b511c1f15fc6ad0a0845de22a59b8a331dd4e08f5dcaaa46ac7f7aaba3c2ca95"
    },
    "quoteRequest": {
      "dry": false,
      "depositMode": "SIMPLE",
      "swapType": "EXACT_INPUT",
      "slippageTolerance": 100,
      "originAsset": "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1",
      "depositType": "ORIGIN_CHAIN",
      "destinationAsset": "nep141:miden-0xe69e6ca6e39df1b10c1e5399399feb.omft.near",
      "amount": "20000000",
      "refundTo": "d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737",
      "refundType": "ORIGIN_CHAIN",
      "recipient": "mm1aqu8zjdwvcgkeug5a67kpwmnsyv2qgp7",
      "recipientType": "DESTINATION_CHAIN",
      "deadline": "2026-12-02T11:51:21.654Z",
      "confidentiality": "basic",
      "quoteWaitingTimeMs": 0,
      "insured": false,
      "appFees": []
    },
    "signature": "ed25519:2ic1Ucs7K9qd22Az9F9AaH3rwsNeQ7MwY1po28axXeUarNY5F1k6tCYbW1tkwWezsvkmvCgwgcawnfViibK5LunK",
    "timestamp": "2026-12-02T11:41:23.137Z",
    "correlationId": "539ab86b-79b7-439e-8970-775c15ef9ddf"
  }
};
