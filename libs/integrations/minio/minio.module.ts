import { DynamicModule, Module } from '@nestjs/common';

import { MINIO_OPTIONS, MinioObjectStorage, OBJECT_STORAGE, type MinioOptions } from './minio-object-storage';

/** Host apps bind the port with `MinioModule.register(options)`; the adapter itself reads no env. */
@Module({})
export class MinioModule {
  static register(options: MinioOptions): DynamicModule {
    return {
      module: MinioModule,
      providers: [
        { provide: MINIO_OPTIONS, useValue: options },
        MinioObjectStorage,
        { provide: OBJECT_STORAGE, useExisting: MinioObjectStorage },
      ],
      exports: [OBJECT_STORAGE],
    };
  }
}
