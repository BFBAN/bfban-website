<template>
  <div class="profile-body">
    <Alert show-icon type="warning" style="width: 100%">
      {{ $t('profile.media.hint1') }}
    </Alert>

    <Card :padding="0" dis-hover>
      <Row slot="title" :gutter="30">
        <Col flex="1">
          <Button @click="$refs['uploadWidget'].onPanelChange()">
            <Icon type="md-add"></Icon>
          </Button>
          <UploadWidget ref="uploadWidget"
                        :uploadWidgetTypeArray="['upload']"
                        accept="image/*,video/mp4,video/webm,video/ogg,.zip"
                        @finish="refreshMedia"></UploadWidget>
        </Col>
        <Col span="8" v-if="media.data.usedStorageQuota && media.data.totalStorageQuota">
          <Poptip placement="bottom-end" trigger="hover" width="400">
            {{ $t('profile.media.capacity') }}
            <span>
            {{ onUnitConversion(media.data.usedStorageQuota) }}/{{ onUnitConversion(media.data.totalStorageQuota) }}
            </span>
            <Progress :percent="percentValue"/>
            <div slot="content">
              <Form label-position="left" :label-width="150">
                <FormItem :label="$t('profile.media.maxFileNumber')">
                  <Input :value="media.data.maxFileNumber" size="small" readonly></Input>
                </FormItem>
                <FormItem :label="$t('profile.media.maxTrafficQuota')">
                  <Input :value="onUnitConversion(media.data.maxTrafficQuota)" size="small" readonly></Input>
                </FormItem>
                <FormItem :label="$t('profile.media.usedStorageQuota')">
                  <Row :gutter="10">
                    <Col flex="1">
                      <Input :value="onUnitConversion(media.data.usedStorageQuota)" size="small" readonly>
                      </Input>
                    </Col>
                    <Col>/</Col>
                    <Col flex="1">
                      <Input :value="onUnitConversion(media.data.totalStorageQuota)" size="small" readonly>
                      </Input>
                    </Col>
                  </Row>
                </FormItem>
                <FormItem :label="$t('profile.media.todayFileNumber')">
                  <Input v-model="media.data.todayFileNumber" size="small" readonly></Input>
                </FormItem>
                <FormItem :label="$t('profile.media.todayTrafficQuota')">
                  <Input :value="onUnitConversion(media.data.todayTrafficQuota)" size="small" readonly>
                  </Input>
                </FormItem>
                <FormItem :label="$t('profile.media.prevResetTime')">
                  <TimeView :time="media.data.prevResetTime">
                    <Time :time="media.data.prevResetTime"></Time>
                  </TimeView>
                </FormItem>
              </Form>
            </div>
          </Poptip>
        </Col>
      </Row>

      <Table :border="false"
             :columns="media.columns"
             :data="media.list"
             class="media-content"></Table>

      <Spin fix v-show="loadList">
        <Loading></Loading>
      </Spin>
    </Card>

    <br>
    <Page class="page"
          show-sizer
          show-total
          show-elevator
          @on-change="handlePageChange"
          @on-page-size-change="handlePageSizeChange"
          :page-size="media.limit"
          :current="media.skip"
          :total="media.total"/>
  </div>
</template>

<script>
import {api, http_token, upload} from "@/assets/js";

import VueViewer from 'v-viewer'
import Vue from "vue";

import UploadWidget from "@/components/UploadWidget";
import TimeView from "@/components/TimeView";
import Loading from "@/components/Loading";
import HtmlLink from "@/components/HtmlLink";

import 'viewerjs/dist/viewer.css'

Vue.use(VueViewer);

export default {
  components: {Loading, TimeView, UploadWidget},
  data() {
    return {
      loadList: true,
      loadStatus: true,
      media: {
        columns: [
          {
            title: 'Name',
            key: 'filename',
            minWidth: 200,
            maxWidth: 400,
            render: (h, params) => {
              return h(HtmlLink, {
                props: {
                  isPoptip: false,
                  text: params.row.filename,
                  href: upload.fileURL(params.row.filename)
                }
              })
            }
          },
          {
            title: 'size',
            key: 'size',
            sortable: true
          },
          {
            title: 'createTime',
            key: 'createTime',
            render: (h, params) => {
              return h(TimeView, {
                props: {
                  time: params.row.createTime
                }
              }, [
                h('Time', {
                  props: {
                    time: params.row.createTime,
                    type: "datetime"
                  }
                })
              ]);
            }
          },
          {
            key: 'btn',
            render: (h, params) => {
              const name = params.row.filename;
              const url = upload.fileURL(name);
              const isImage = /\.(png|jpe?g|gif|webp)$/i.test(name);
              const label = this.$t(/\.zip$/i.test(name) ? 'profile.chat.download' : 'profile.chat.look');
              if (isImage) {
                return h('Button', {on: {click: () => this.openViewImage(name, url)}}, label);
              }
              return h('Button', {
                props: {to: url, target: '_blank'},
                attrs: {rel: 'noopener noreferrer'},
              }, label);
            }
          }
        ],
        images: {},
        data: {},
        list: [],
        limit: 10,
        skip: 1,
        total: 0
      }
    }
  },
  created() {
    this.http = http_token.call(this);
    this.refreshMedia();
  },
  methods: {
    handlePageChange(num) {
      this.media.skip = num;
      this.getMediaList();
    },
    handlePageSizeChange(num) {
      this.media.limit = num;
      this.media.skip = 1;
      this.getMediaList();
    },
    refreshMedia() {
      this.getMedia();
      this.getMediaList();
    },
    /**
     * 全屏查看图片
     * @param image
     */
    openViewImage(name, url) {
      let img_array = [];
      this.media.images[name] = url;
      for (const imagesKey in this.media.images) {
        img_array.push(this.media.images[imagesKey])
      }
      this.$viewerApi({
        options: {
          keyboard: false,
          fullscreen: true
        },
        images: img_array,
      })
    },
    /**
     * 查询媒体信息
     */
    getMedia() {
      this.loadStatus = true
      this.http.get(api["service_myStorageQuota"], {}).then(res => {
        const d = res.data;
        if (d.success === 1) {
          this.media.data = d.data;
        }
        this.loadStatus = false
      })
    },
    /**
     * 查询媒体列表
     */
    getMediaList() {
      this.loadList = true;
      this.http.get(api["service_myFiles"], {
        params: {
          limit: this.media.limit,
          skip: (this.media.skip - 1) * this.media.limit,
        }
      }).then(res => {
        const d = res.data;
        if (d.success === 1) {
          this.media.list = d.data.map(file => ({...file, size: this.onUnitConversion(file.size)}));
          this.media.total = d.total;
        } else {
          this.$Message.error(d.message || d.code);
        }
      }).catch(error => {
        this.$Message.error(error.message);
      }).finally(() => {
        this.loadList = false;
      });
    },
    /**
     * Storage unit conversion
     * @param limit
     * @returns {string}
     */
    onUnitConversion(limit) {
      let size = "";
      if (limit < 0.1 * 1024) {
        size = limit.toFixed(2) + "B"
      } else if (limit < 0.1 * 1024 * 1024) {
        size = (limit / 1024).toFixed(2) + "KB"
      } else if (limit < 0.1 * 1024 * 1024 * 1024) {
        size = (limit / (1024 * 1024)).toFixed(2) + "MB"
      } else {
        size = (limit / (1024 * 1024 * 1024)).toFixed(2) + "GB"
      }

      var sizeStr = size + "";
      var index = sizeStr.indexOf(".");
      var dou = sizeStr.substr(index + 1, 2)
      if (dou == "00") {
        return sizeStr.substring(0, index) + sizeStr.substr(index + 3, 2)
      }
      return size;
    }
  },
  computed: {
    percentValue() {
      return Number(((this.media.data.usedStorageQuota / this.media.data.totalStorageQuota) * 100).toFixed(2));
    }
  }
}
</script>

<style lang="less">
.media-content {
  background-color: rgb(0 0 0 / 2%);
}

.media-file-detila {
  height: 200px;
  width: 100%;
  margin-bottom: 10px;
  display: flex;
  justify-content: center;
  align-items: center;
}
</style>
