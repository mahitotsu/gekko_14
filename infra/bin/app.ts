import * as cdk from 'aws-cdk-lib';
import { ProbeStack } from '../lib/probe-stack';

const app = new cdk.App();
new ProbeStack(app, 'GekkoProbeStack', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-northeast-1' },
});
