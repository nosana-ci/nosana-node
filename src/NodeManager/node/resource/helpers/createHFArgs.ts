import { ContainerCreateOptions } from 'dockerode';


export const createHFArgs = (
  volumeName: string,
  hf: {
    repo: string;
    revision?: string;
    files?: string[];
  },
  accessToken: string | undefined,
  image: string,
): ContainerCreateOptions => ({
  AttachStdin: false,
  AttachStdout: true,
  AttachStderr: true,
  Tty: false,
  OpenStdin: false,
  StdinOnce: false,
  Cmd: [
    'HF',
    hf.repo,
    hf.revision ?? (hf.files ? 'main' : ''),
    hf.files ? hf.files.join(',') : '',
  ],
  Image: image,
  Env: accessToken ? [`HUGGING_FACE_TOKEN=${accessToken}`] : undefined,
  HostConfig: {
    Mounts: [
      {
        Target: '/s3/temp',
        Source: volumeName,
        Type: 'volume',
      },
    ],
  },
});
