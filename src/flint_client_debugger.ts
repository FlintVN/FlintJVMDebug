
import {
    StackFrame, Source,
    Variable, Breakpoint
} from '@vscode/debugadapter';
import fs = require('fs');
import * as path from "path";
import { calcCrc } from './flint_common'
import { FlintMutex } from './flint_mutex';
import { FlintVariableValue } from './flint_value_info';
import { FlintDataResponse } from './flint_data_response';
import { FlintExceptionInfo } from './flint_exception_info';
import { FlintLineInfo } from './class_loader/flint_line_info'
import { FlintStackFrame } from './class_loader/flint_stack_frame';
import { FlintClassLoader } from './class_loader/flint_class_loader';
import { FlintFieldInfo } from './class_loader/flint_field_info';
import { FlintClient } from './flint_client';
import { FlintDbgCmd} from './flint_debug_enum_types';
import { FlintFileMode } from './flint_debug_enum_types';
import { FlintDbgRespCode } from './flint_debug_enum_types';

export class FlintClientDebugger {
    private static readonly DBG_STATUS_STOP: number = 0x01;
    private static readonly DBG_STATUS_STOP_SET: number = 0x02;
    private static readonly DBG_STATUS_EXCP: number = 0x04;
    private static readonly DBG_STATUS_CONSOLE: number = 0x08;
    private static readonly DBG_STATUS_DONE: number = 0x40;
    private static readonly DBG_STATUS_RESET: number = 0x80;

    private static TCP_TIMEOUT_DEFAULT: number = 200;
    private static READ_STATUS_INVERVAL: number = 100;

    private readonly client: FlintClient;

    private isSys64 : boolean = false;

    private rxData: Buffer = Buffer.alloc(256 * 1024);
    private rxDataTotalLength: number = 0;
    private rxDataLengthReceived: number = 0;

    private requestStatusTask?: NodeJS.Timeout;
    private requestConsoleTask?: NodeJS.Timeout;

    private currentStatus: number = FlintClientDebugger.DBG_STATUS_STOP;
    private currentStackFrames?: FlintStackFrame[];
    private currentBreakpoints: FlintLineInfo[] = [];

    private tcpMutex = new FlintMutex();

    private variableReferenceMap = new Map<bigint, FlintVariableValue>;

    private handleToReference = new Map<number, bigint>;
    private referenceToHandle = new Map<bigint, number>;
    private nextHandle: number = 1;

    private stopCallback?: (reason?: string) => void;
    private errorCallback?: () => void;
    private closeCallback?: () => void;
    private stdoutCallback?: (data: string) => void;
    private receivedCallback?: (response: FlintDataResponse) => void;

    public constructor(client: FlintClient) {
        this.client = client;
        let startTime = performance.now();

        this.client.on('data', (data: Buffer) => {
            const endTime = performance.now();
            if(endTime < startTime || (endTime - startTime) >= 200 && this.rxDataLengthReceived > 0) {
                this.rxDataLengthReceived = 0;
                this.rxDataTotalLength = 0;
            }
            startTime = endTime;

            if(!this.receivedCallback) return;

            if(this.rxDataLengthReceived === 0) {
                let index = -1;
                for(let i = 0; i < data.length; i++) {
                    if(data[i] === 0) {
                        index = i;
                        break;
                    }
                }
                if(index === -1) return;
                data.copy(this.rxData, 0, index);
                this.rxDataLengthReceived = data.length - index;
            }
            else {
                data.copy(this.rxData, this.rxDataLengthReceived);
                this.rxDataLengthReceived += data.length;
            }
            if(this.rxDataLengthReceived >= 4)
                this.rxDataTotalLength = (this.rxData[1] >>> 6) | (this.rxData[2] << 2) | (this.rxData[3] << 10);
            if(this.rxDataTotalLength > 0 && this.rxDataLengthReceived >= this.rxDataTotalLength) {
                const cmd = this.rxData[1] & 0x3F;
                const sys64 = (this.rxData[4] & 0x80) != 0;
                const responseCode = this.rxData[4] & 0x7F;
                const crc1 = this.rxData[this.rxDataTotalLength - 2] | (this.rxData[this.rxDataTotalLength - 1] << 8);
                let crc2 = calcCrc(this.rxData, 0, this.rxDataTotalLength - 2);
                if(crc1 === crc2) {
                    const responseData = Buffer.alloc(this.rxDataTotalLength - 7);
                    this.isSys64 = sys64;
                    this.rxData.copy(responseData, 0, 5);
                    this.receivedCallback(new FlintDataResponse(cmd, responseCode, responseData));
                    this.receivedCallback = undefined;
                }
                this.rxDataLengthReceived = 0;
                this.rxDataTotalLength = 0;
            }
        });

        this.client.on('error', (err) => {
            if(this.errorCallback)
                this.errorCallback();
        });

        this.client.on('close', () => {
            if(this.closeCallback) {
                if(this.requestConsoleTask) {
                    clearTimeout(this.requestConsoleTask);
                    this.requestConsoleTask = undefined;
                }
                if(this.requestStatusTask) {
                    clearTimeout(this.requestStatusTask);
                    this.requestStatusTask = undefined;
                }
                this.closeCallback();
            }
        });
    }

    private startReadStatusTask() {
        const timeoutCallback = async () => {
            if(this.client.isConnected() === true) {
                const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_READ_STATUS);
                if(resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK) {
                    const status = resp.readU8();
                    if(!(status & FlintClientDebugger.DBG_STATUS_RESET)) {
                        const tmp = this.currentStatus;
                        this.currentStatus = status;
                        if((this.currentStatus & (FlintClientDebugger.DBG_STATUS_DONE | FlintClientDebugger.DBG_STATUS_RESET)) === FlintClientDebugger.DBG_STATUS_DONE) {
                            if(this.requestConsoleTask) {
                                clearTimeout(this.requestConsoleTask);
                                this.requestConsoleTask = undefined;
                            }
                            if(this.stdoutCallback && (status & FlintClientDebugger.DBG_STATUS_CONSOLE))
                                await this.readConsole();
                            if(this.stopCallback)
                                this.stopCallback('done');
                        }
                        else if((this.currentStatus & FlintClientDebugger.DBG_STATUS_STOP_SET) && (this.currentStatus & FlintClientDebugger.DBG_STATUS_STOP)) {
                            this.currentStackFrames = undefined;
                            if(this.stopCallback) {
                                let reason = undefined;
                                if(this.currentStatus & FlintClientDebugger.DBG_STATUS_EXCP)
                                    reason = 'exception';
                                this.stopCallback(reason);
                            }
                        }
                        else if((tmp & FlintClientDebugger.DBG_STATUS_STOP) !== (this.currentStatus & FlintClientDebugger.DBG_STATUS_STOP)) {
                            this.currentStackFrames = undefined;
                            if(this.stopCallback && (this.currentStatus & FlintClientDebugger.DBG_STATUS_STOP))
                                this.stopCallback();
                        }
                    }
                }
                this.requestStatusTask = setTimeout(timeoutCallback, FlintClientDebugger.READ_STATUS_INVERVAL);
            }
        };
        this.requestStatusTask = setTimeout(timeoutCallback, FlintClientDebugger.READ_STATUS_INVERVAL);
    }

    private async readConsole() {
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_READ_CONSOLE);
        if(resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK) {
            const text = resp.readAllAsString();
            if(text != null) {
                if(this.stdoutCallback)
                    this.stdoutCallback(text);
            }
        }
    }

    private startReadConsoleTask() {
        const timeoutCallback = async () => {
            if(this.stdoutCallback && this.client.isConnected() === true) {
                if(this.currentStatus & FlintClientDebugger.DBG_STATUS_CONSOLE)
                    await this.readConsole();
                this.requestConsoleTask = setTimeout(timeoutCallback, FlintClientDebugger.READ_STATUS_INVERVAL * 3);
            }
        };
        this.requestConsoleTask = setTimeout(timeoutCallback, FlintClientDebugger.READ_STATUS_INVERVAL * 3);
    }

    public startCheckStatus() {
        this.startReadStatusTask();
        this.startReadConsoleTask();
    }

    private onReceived(callback: (response: FlintDataResponse) => void) {
        this.receivedCallback = callback;
    }

    private removeReceivedListeners() {
        this.receivedCallback = undefined;
    }

    public on(event: 'stop', callback: (reason?: string) => void): this;
    public on(event: 'error', callback: () => void): this;
    public on(event: 'close', callback: () => void): this;
    public on(event: 'stdout', callback: (data: string) => void): this;

    public on(event: string, callback: Function): this {
        if(event === 'stop')
            this.stopCallback = callback as ((reason?: string) => void);
        else if(event === 'error')
            this.errorCallback = callback as (() => void);
        else if(event === 'close')
            this.closeCallback = callback as (() => void);
        else if(event === 'stdout')
            this.stdoutCallback = callback as ((data: string) => void);
        return this;
    }

    public removeAllListeners() {
        this.stopCallback = undefined;
        this.errorCallback = undefined;
        this.closeCallback = undefined;
    }

    public async connect(): Promise<boolean> {
        return this.client.connect();
    }

    private sendCmd(cmd: FlintDbgCmd, data?: Buffer, timeout: number = FlintClientDebugger.TCP_TIMEOUT_DEFAULT): Promise<FlintDataResponse | undefined> {
        return this.tcpMutex.lock(() => new Promise((resolve) => {
            const length = 1 + 3 + (data ? data.length : 0) + 2;
            const txData = Buffer.alloc(length);
            txData[0] = 0x00;
            txData[1] = cmd & 0x3F;
            txData[1] |= (length << 6) & 0xC0;
            txData[2] = (length >>> 2) & 0xFF;
            txData[3] = (length >>> 10) & 0xFF;
            if(data) for(let i = 0; i < data.length; i++)
                txData[i + 4] = data[i];
            const crc = calcCrc(txData, 0, txData.length - 2);
            txData[txData.length - 2] = (crc >>> 0) & 0xFF;
            txData[txData.length - 1] = (crc >>> 8) & 0xFF;
            const timeoutTask = setTimeout(() => {
                this.removeReceivedListeners();
                resolve(undefined);
            }, timeout);
            this.onReceived((resp) => {
                if(resp.cmd === cmd) {
                    clearTimeout(timeoutTask);
                    resolve(resp);
                }
            });
            if(!this.client.write(txData)) {
                this.removeReceivedListeners();
                clearTimeout(timeoutTask);
                resolve(undefined);
            }
        }));
    }

    private static putConstUtf8ToBuffer(buff: Buffer, str: string, offset: number): number {
        buff[offset++] = (str.length >>> 0) & 0xFF;
        buff[offset++] = (str.length >>> 8) & 0xFF;
        const data = Buffer.from(str);
        data.copy(buff, offset);
        return offset + data.length + 1;
    }

    public async startDebugSessionRequest(program: string, timeout: number = 5000): Promise<boolean> {
        const txBuff = Buffer.alloc(2 + program.length + 1);
        FlintClientDebugger.putConstUtf8ToBuffer(txBuff, program, 0);
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_START_DEBUG_SESSION, txBuff, timeout);
        return resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK;
    }

    public async runRequest(): Promise<boolean> {
        this.currentStackFrames = undefined;
        if(!(this.currentStatus & FlintClientDebugger.DBG_STATUS_STOP))
            return true;
        else {
            const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_RUN);
            return resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK;
        }
    }

    public async stopRequest(): Promise<boolean> {
        this.currentStackFrames = undefined;
        if(this.currentStatus & FlintClientDebugger.DBG_STATUS_STOP)
            return true;
        else {
            const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_STOP);
            return resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK;
        };
    }

    public async removeAllBreakPoints(): Promise<boolean> {
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_REMOVE_ALL_BKP);
        return resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK;
    }

    private getRemovedBreakpoints(lines: number[], source: string): FlintLineInfo[] {
        const ret: FlintLineInfo[] = [];
        for(let i = 0; i < this.currentBreakpoints.length; i++) {
            const srcFile = this.currentBreakpoints[i].classLoader.sourceFile;
            const index = source.indexOf(srcFile);
            if((index >= 0) && ((index + srcFile.length) === source.length)) {
                let isContain = false;
                for(let j = 0; j < lines.length; j++) {
                    if(this.currentBreakpoints[i].line === lines[j]) {
                        isContain = true;
                        break;
                    }
                }
                if(!isContain)
                    ret.push(this.currentBreakpoints[i]);
            }
        }
        return ret;
    }

    private isBreakpointExists(line: number, source: string): boolean {
        return this.currentBreakpoints.some((item) => {
            if(item.line === line) {
                const srcFile = item.classLoader.sourceFile;
                const index = source.indexOf(srcFile);
                if((index >= 0) && ((index + srcFile.length) === source.length))
                    return true;
            }
            return false;
        });
    }

    private async removeBreakPoints(lineInfo: FlintLineInfo): Promise<boolean> {
        const line = lineInfo;
        const className = line.classLoader.thisClass.replace(/\\/g, '/');
        const methodName = line.methodInfo.name;
        const descriptor = line.methodInfo.descriptor;
        let bufferSize = 4;
        bufferSize += 2 + className.length + 1;
        bufferSize += 2 + methodName.length + 1;
        bufferSize += 2 + descriptor.length + 1;

        const txBuff = Buffer.alloc(bufferSize);
        let index = 0;

        /* pc value */
        txBuff[index++] = (line.pc >>> 0) & 0xFF;
        txBuff[index++] = (line.pc >>> 8) & 0xFF;
        txBuff[index++] = (line.pc >>> 16) & 0xFF;
        txBuff[index++] = (line.pc >>> 24) & 0xFF;

        /* class name */
        index = FlintClientDebugger.putConstUtf8ToBuffer(txBuff, className, index);

        /* method name */
        index = FlintClientDebugger.putConstUtf8ToBuffer(txBuff, methodName, index);

        /* descriptor */
        index = FlintClientDebugger.putConstUtf8ToBuffer(txBuff, descriptor, index);

        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_REMOVE_BKP, txBuff);
        if(resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK) {
            const index = this.currentBreakpoints.findIndex(item => item === line);
            this.currentBreakpoints.splice(index, 1);
            return true;
        }
        return false;
    }

    private async addBreakPoints(lineInfo: FlintLineInfo): Promise<boolean> {
        const line = lineInfo;
        const className = line.classLoader.thisClass.replace(/\\/g, '/');
        const methodName = line.methodInfo.name;
        const descriptor = line.methodInfo.descriptor;
        let bufferSize = 4;
        bufferSize += 2 + className.length + 1;
        bufferSize += 2 + methodName.length + 1;
        bufferSize += 2 + descriptor.length + 1;

        const txBuff = Buffer.alloc(bufferSize);
        let index = 0;

        /* pc value */
        txBuff[index++] = (line.pc >>> 0) & 0xFF;
        txBuff[index++] = (line.pc >>> 8) & 0xFF;
        txBuff[index++] = (line.pc >>> 16) & 0xFF;
        txBuff[index++] = (line.pc >>> 24) & 0xFF;

        /* class name */
        index = FlintClientDebugger.putConstUtf8ToBuffer(txBuff, className, index);

        /* method name */
        index = FlintClientDebugger.putConstUtf8ToBuffer(txBuff, methodName, index);

        /* descriptor */
        index = FlintClientDebugger.putConstUtf8ToBuffer(txBuff, descriptor, index);

        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_ADD_BKP, txBuff);
        if(resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK) {
            this.currentBreakpoints.push(line);
            return true;
        }
        return false;
    }

    public async setExceptionBreakPointsRequest(isEnabled: boolean): Promise<boolean> {
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_SET_EXCP_MODE, Buffer.from([isEnabled ? 1 : 0]));
        return resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK;
    }

    public async readExceptionInfo(): Promise<FlintExceptionInfo | undefined> {
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_READ_EXCP_INFO);
        if(resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK) {
            const type = resp.readString();
            const msg = resp.readString();
            return new FlintExceptionInfo(type, msg);
        }
        else
            return undefined;
    }

    public async setBreakPointsRequest(lines: number[], source: string): Promise<Breakpoint[]> {
        if(fs.existsSync(source))
            source = fs.realpathSync.native(source);
        source = source.replace(/\\/g, '\/');
        let bkps = this.getRemovedBreakpoints(lines, source);
        if(bkps.length > 0) {
            for(let i = 0; i < bkps.length; i++)
                await this.removeBreakPoints(bkps[i]);
        }
        const ret: Breakpoint[] = [];
        const bkpSource = new Source(path.basename(source), source);
        for(let i = 0; i < lines.length; i++) {
            if(!this.isBreakpointExists(lines[i], source)) {
                const lineInfo = FlintLineInfo.getLineInfoFromLine(lines[i], source);
                if(lineInfo) {
                    const verified = await this.addBreakPoints(lineInfo);
                    ret.push(new Breakpoint(verified, lineInfo.line, 1, bkpSource));
                }
                else
                    ret.push(new Breakpoint(false, lines[i], 1, bkpSource));
            }
            else
                ret.push(new Breakpoint(true, lines[i], 1, bkpSource));
        }
        return ret;
    }

    private async readStackFrame(frameId: number): Promise<FlintStackFrame | undefined> {
        const txData: Buffer = Buffer.alloc(4);
        txData[0] = frameId & 0xFF;
        txData[1] = (frameId >>> 8) & 0xFF;
        txData[2] = (frameId >>> 16) & 0xFF;
        txData[3] = (frameId >>> 24) & 0xFF;
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_READ_STACK_TRACE, txData);
        if(resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK) {
            const currentStack = resp.readU32();
            const currentStackIndex = currentStack & 0x7FFFFFFF;
            const isEndStack = (currentStack & 0x80000000) ? true : false;
            if(currentStackIndex !== frameId)
                return undefined;
            const pc = resp.readU32();
            const clsName = resp.readString();
            const name = resp.readString();
            const desc = resp.readString();
            const lineInfo = FlintLineInfo.getLineInfoFromPc(pc, clsName, name, desc);
            const methodInfo = lineInfo.methodInfo;
            let localVar = undefined;
            if(methodInfo.attributeCode) {
                const localVarAttr = methodInfo.attributeCode.getLocalVariables();
                if(localVarAttr) {
                    localVar = [];
                    for(let i = 0; i < localVarAttr.localVariables.length; i++) {
                        const tmp = localVarAttr.localVariables[i];
                        if(tmp.startPc <= pc && pc < (tmp.startPc + tmp.length))
                            localVar.push(tmp);
                    }
                    if(localVar.length === 0)
                        localVar = undefined;
                }
            }
            return new FlintStackFrame(frameId, lineInfo, isEndStack, localVar);
        }
        return undefined;
    }

    public async restartRequest(timeout: number = 5000): Promise<boolean> {
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_RESTART, undefined, timeout);
        return resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK;
    }

    public async terminateRequest(timeout: number = 5000): Promise<boolean> {
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_TERMINATE, undefined, timeout);
        return resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK;
    }

    private async stepRequest(stepCmd: number, stepCodeLength: number): Promise<boolean> {
        this.currentStackFrames = undefined;
        if(stepCmd != FlintDbgCmd.DBG_CMD_STEP_OUT) {
            const txData = Buffer.alloc(4);
            txData[0] = stepCodeLength & 0xFF;
            txData[1] = (stepCodeLength >>> 8) & 0xFF;
            txData[2] = (stepCodeLength >>> 16) & 0xFF;
            txData[3] = (stepCodeLength >>> 24) & 0xFF;
            const resp = await this.sendCmd(stepCmd, txData);
            return resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK;
        }
        else {
            const resp = await this.sendCmd(stepCmd);
            return resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK;
        }
    }

    public async stepInRequest(): Promise<boolean> {
        if(this.currentStackFrames)
            return await this.stepRequest(FlintDbgCmd.DBG_CMD_STEP_IN, this.currentStackFrames[0].lineInfo.codeLength);
        else {
            const currentPoint = await this.readStackFrame(0);
            if(!currentPoint)
                return false;
            else
                return await this.stepRequest(FlintDbgCmd.DBG_CMD_STEP_IN, currentPoint.lineInfo.codeLength);
        }
    }

    public async stepOverRequest(): Promise<boolean> {
        if(this.currentStackFrames)
            return await this.stepRequest(FlintDbgCmd.DBG_CMD_STEP_OVER, this.currentStackFrames[0].lineInfo.codeLength);
        else {
            const currentPoint = await this.readStackFrame(0);
            if(!currentPoint)
                return false;
            else
                return await this.stepRequest(FlintDbgCmd.DBG_CMD_STEP_OVER, currentPoint.lineInfo.codeLength);
        };
    }

    public async stepOutRequest(): Promise<boolean> {
        return await this.stepRequest(FlintDbgCmd.DBG_CMD_STEP_OUT, 0);
    }

    private static getSimpleNames(name: string): string[] {
        let simple = '';
        const ret: string[] = [];
        const tmp = name.split(';');
        for(let i = 0; i < tmp.length; i++) {
            if(tmp[i] === '')
                continue;
            let dimension = 0;
            while(name.charAt(dimension) === '[') dimension++;
            if(dimension > 0 && tmp[i].charAt(dimension) !== 'L') {
                switch(tmp[i].charAt(dimension)) {
                    case 'Z': simple = "boolean"; break;
                    case 'C': simple = "char"; break;
                    case 'F': simple = "float"; break;
                    case 'D': simple = "double"; break;
                    case 'B': simple = "byte"; break;
                    case 'S': simple = "short"; break;
                    case 'I': simple = "int"; break;
                    case 'J': simple = "long"; break;
                    default:  simple = tmp[i].substring(dimension); break;
                }
            }
            else {
                const start = dimension + ((name.charAt(dimension) === 'L') ? 1 : 0);
                simple = tmp[i].substring(start);
            }
            if(dimension > 0)
                simple = simple.concat("[]".repeat(dimension));
            ret.push(simple);
        }
        return ret;
    }

    private static getShortenName(name: string): string {
        let dotIndexLastIndex = name.lastIndexOf('\/');
        if(dotIndexLastIndex < 0)
            dotIndexLastIndex = name.lastIndexOf('.');
        if(dotIndexLastIndex >= 0)
            return name.substring(dotIndexLastIndex + 1);
        return name;
    }

    private static convertToStackFrame(stackFrames: FlintStackFrame[]): StackFrame[] {
        const ret: StackFrame[] = [];
        for(let i = 0; i < stackFrames.length; i++) {
            const lineInfo = stackFrames[i].lineInfo;
            const srcPath = lineInfo.classLoader.getSourcePath();
            const src = new Source(lineInfo.classLoader.sourceFile, srcPath ? srcPath : undefined);
            let methodName = lineInfo.classLoader.thisClass;
            let dotIndexLastIndex = methodName.lastIndexOf('\/');
            dotIndexLastIndex = (dotIndexLastIndex < 0) ? 0 : (dotIndexLastIndex + 1);
            methodName = methodName.substring(dotIndexLastIndex, methodName.length);
            methodName += '.' + lineInfo.methodInfo.name + '(';
            const descriptor = lineInfo.methodInfo.descriptor;
            const names = this.getSimpleNames(descriptor.substring(1, descriptor.lastIndexOf(')')));
            for(let i = 0; i < names.length; i++) {
                methodName += this.getShortenName(names[i]);
                if((i + 1) < names.length)
                    methodName += ', ';
            }
            methodName += ')';
            const sf = new StackFrame(stackFrames[i].frameId, methodName, src, lineInfo.line);
            sf.instructionPointerReference = lineInfo.pc.toString();
            ret.push(sf);
        }
        return ret;
    }

    private addToRefMap(valueInfo: FlintVariableValue) {
        if((!FlintClientDebugger.isPrimType(valueInfo.type)) && (valueInfo.value !== undefined)) {
            const reference = BigInt(valueInfo.value);
            if(reference !== 0n) {
                if(!this.variableReferenceMap.has(reference))
                    this.variableReferenceMap.set(reference, valueInfo);
            }
        }
    }

    private getHandle(reference: bigint): number {
        let handle = this.referenceToHandle.get(reference);
        if(handle === undefined) {
            handle = this.nextHandle++;
            if(this.nextHandle > 0x7FFFFFFF)
                this.nextHandle = 1;
            this.referenceToHandle.set(reference, handle);
            this.handleToReference.set(handle, reference);
        }
        return handle;
    }

    private clearReferences() {
        this.variableReferenceMap.clear();
        this.handleToReference.clear();
        this.referenceToHandle.clear();
    }

    public async stackFrameRequest(): Promise<StackFrame[] | undefined> {
        if(this.currentStackFrames)
            return FlintClientDebugger.convertToStackFrame(this.currentStackFrames);
        else {
            const ret: FlintStackFrame[] = [];
            let frameId = 0;
            while(true) {
                const stackFrame = await this.readStackFrame(frameId);
                if(stackFrame) {
                    ret.push(stackFrame);
                    if(stackFrame.isEndFrame) {
                        this.currentStackFrames = ret;
                        return FlintClientDebugger.convertToStackFrame(this.currentStackFrames);
                    }
                    else
                        frameId++;
                }
                else
                    return undefined;
            }
        }
    }

    private static isPrimType(descriptor: string): boolean {
        if(descriptor.length === 1) {
            switch(descriptor) {
                case 'Z':
                case 'C':
                case 'F':
                case 'D':
                case 'B':
                case 'S':
                case 'I':
                case 'J': return true;
                default:  return false;
            }
        }
        return false;
    }

    private static isArrayType(descriptor: string): boolean {
        if(descriptor.length >= 1) {
            switch(descriptor.charAt(0)) {
                case '[':
                    return true;
                default:
                    return false;
            }
        }
        return false;
    }

    private getComponentSize(arrayDescriptor: string): number {
        let index = 0;
        if(arrayDescriptor.charAt(index) === '[')
            index++;
        switch(arrayDescriptor.charAt(index)) {
            case 'Z':
            case 'B': return 1;
            case 'C':
            case 'S': return 2;
            case 'J':
            case 'D': return 8;
            case 'L':
            case '[': return this.isSys64 ? 8 : 4;
            default:  return 4;
        }
    }

    private static binaryToInt32(binary: number): number {
        const buffer = new ArrayBuffer(4);
        const view = new DataView(buffer);
        view.setUint32(0, binary);
        return view.getInt32(0);
    }

    private static binaryToFloat32(binary: number): number {
        const buffer = new ArrayBuffer(4);
        const view = new DataView(buffer);
        view.setUint32(0, binary);
        return view.getFloat32(0);
    }

    private static binaryToInt64(binary: bigint): bigint {
        const buffer = new ArrayBuffer(8);
        const view = new DataView(buffer);
        view.setUint32(0, Number(binary >> 32n));
        view.setUint32(4, Number(binary & 0xFFFFFFFFn));
        return view.getBigInt64(0);
    }

    private static binaryToFloat64(binary: bigint): number {
        const buffer = new ArrayBuffer(8);
        const view = new DataView(buffer);
        view.setUint32(0, Number(binary >> 32n));
        view.setUint32(4, Number(binary & 0xFFFFFFFFn));
        return view.getFloat64(0);
    }

    private static getPrimDisplayValue(value: number | bigint, descriptor: string): number | bigint | string {
        if(descriptor === 'F')
            return this.binaryToFloat32(value as number);
        else if(descriptor === 'D')
            return this.binaryToFloat64(value as bigint);
        else if(descriptor === 'C')
            return '\'' + String.fromCharCode(value as number) + '\'';
        else if(descriptor === 'Z')
            return (value === 0) ? 'false' : 'true';
        else if(descriptor === 'J')
            return this.binaryToInt64(value as bigint);
        else
            return this.binaryToInt32(value as number);
    }

    private async convertToVariable(valueInfos: FlintVariableValue[]) : Promise<Variable[]> {
        const ret: Variable[] = [];
        for(let i = 0; i < valueInfos.length; i++) {
            if(FlintClientDebugger.isPrimType(valueInfos[i].type)) {
                const displayValue = FlintClientDebugger.getPrimDisplayValue(valueInfos[i].value as number | bigint, valueInfos[i].type);
                ret.push({name: valueInfos[i].name, value: displayValue.toString(), variablesReference: 0});
            }
            else {
                let reference = 0;
                let displayValue;
                const objRef = (valueInfos[i].value !== undefined) ? BigInt(valueInfos[i].value as number | bigint) : undefined;
                if(objRef === undefined)
                    displayValue = 'not available';
                else if(objRef === 0n)
                    displayValue = 'null';
                else if(FlintClientDebugger.isArrayType(valueInfos[i].type)) {
                    const arrayLength = valueInfos[i].size / this.getComponentSize(valueInfos[i].type);
                    let type = FlintClientDebugger.getSimpleNames(valueInfos[i].type)[0];
                    type = FlintClientDebugger.getShortenName(type);
                    type = type.replace('[]', '[' + arrayLength + ']');
                    displayValue = type;
                    reference = this.getHandle(objRef);
                }
                else {
                    const str = await this.checkAndReadString(objRef, valueInfos[i].type);
                    if(str !== undefined)
                        displayValue = str;
                    else {
                        const biginteger = await this.checkAndReadBigInteger(objRef, valueInfos[i].type);
                        if(biginteger != undefined)
                            displayValue = biginteger.toString() + "n";
                        else {
                            let type = FlintClientDebugger.getSimpleNames(valueInfos[i].type)[0];
                            type = FlintClientDebugger.getShortenName(type);
                            displayValue = type;
                        }
                    }
                    reference = this.getHandle(objRef);
                }
                ret.push({name: valueInfos[i].name, value: displayValue.toString(), variablesReference: reference});
            }
        }
        return ret;
    }

    public async readLocalVariables(frameId: number): Promise<Variable[] | undefined> {
        this.clearReferences();

        let stackFrame: FlintStackFrame;
        if(this.currentStackFrames && this.currentStackFrames.length > frameId)
            stackFrame = this.currentStackFrames[frameId];
        else {
            const tmp = await this.readStackFrame(frameId);
            if(tmp === undefined)
                return undefined;
            stackFrame = tmp;
        };

        if(stackFrame.localVariables === undefined)
            return undefined;
        const valueInfos: FlintVariableValue[] = [];
        for(let i = 0; i < stackFrame.localVariables.length; i++) {
            const result = await this.readLocalRequest(stackFrame, i);
            if(result === undefined) {
                const name = stackFrame.localVariables[i].name;
                const descriptor = stackFrame.localVariables[i].descriptor;
                valueInfos.push(new FlintVariableValue(name, descriptor, undefined, 0));
            }
            else
                valueInfos.push(result);
        }
        return await this.convertToVariable(valueInfos);
    }

    public async readVariable(handle: number): Promise<Variable[] | undefined> {
        const reference = this.handleToReference.get(handle);
        if(reference === undefined)
            return undefined;
        const variableValue = await this.readVariableRequest(reference);
        if(variableValue !== undefined)
            return this.convertToVariable(variableValue);
        return undefined;
    }

    public async readField(handle: number, fieldName: string): Promise<Variable | undefined> {
        const variableValue = await this.readVariable(handle);
        if(variableValue !== undefined)
            return variableValue.find((item) => item.name === fieldName) as Variable;
        return undefined;
    }

    private async readLocalRequest(stackFrame: FlintStackFrame, variable: number | string): Promise<FlintVariableValue | undefined> {
        const localVariableInfo = stackFrame.getLocalVariableInfo(variable);
        if(!localVariableInfo)
            return undefined;
        const c = localVariableInfo.descriptor.charAt(0);
        const variableType = (c === 'J' || c === 'D') ? 2 : ((c === 'L' || c === '[') ? 1 : 0);
        const txBuff = Buffer.alloc(8);
        const frameId = (stackFrame.frameId & 0x3FFFFFFF) | (variableType << 30);
        txBuff[0] = (frameId >>> 0) & 0xFF;
        txBuff[1] = (frameId >>> 8) & 0xFF;
        txBuff[2] = (frameId >>> 16) & 0xFF;
        txBuff[3] = (frameId >>> 24) & 0xFF;
        txBuff[4] = (localVariableInfo.index >>> 0) & 0xFF;
        txBuff[5] = (localVariableInfo.index >>> 8) & 0xFF;
        txBuff[6] = (localVariableInfo.index >>> 16) & 0xFF;
        txBuff[7] = (localVariableInfo.index >>> 24) & 0xFF;
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_READ_LOCAL, txBuff);
        if(!(resp && resp.responseCode === FlintDbgRespCode.DBG_RESP_OK))
            return undefined;
        const size = resp.readU32();
        const value = (() => {
            switch (variableType) {
                case 0: return resp.readU32();
                case 2: return resp.readU64();
                default: return this.isSys64 ? resp.readU64() : resp.readU32();
            }
        })();
        const name = localVariableInfo.name;
        if(FlintClientDebugger.isPrimType(localVariableInfo.descriptor))
            return new FlintVariableValue(name, localVariableInfo.descriptor, value, size);
        else {
            let type = '';
            if(variableType === 1)
                type = resp.readString();
            if(type === '')
                type = localVariableInfo.descriptor;
            const reference = BigInt(value);
            const ret = new FlintVariableValue(name, type, reference, size);
            this.addToRefMap(ret);
            return ret;
        }
    }

    private async readFieldRequest(reference: bigint, fieldInfo: FlintFieldInfo): Promise<FlintVariableValue | undefined> {
        const buffLen = (this.isSys64 ? 8 : 4) + 2 + fieldInfo.name.length + 1;
        const txBuff = Buffer.alloc(buffLen);
        let index = 0;
        txBuff[index++] = Number((reference >> 0n) & 0xFFn);
        txBuff[index++] = Number((reference >> 8n) & 0xFFn);
        txBuff[index++] = Number((reference >> 16n) & 0xFFn);
        txBuff[index++] = Number((reference >> 24n) & 0xFFn);
        if (this.isSys64) {
            txBuff[index++] = Number((reference >> 32n) & 0xFFn);
            txBuff[index++] = Number((reference >> 40n) & 0xFFn);
            txBuff[index++] = Number((reference >> 48n) & 0xFFn);
            txBuff[index++] = Number((reference >> 56n) & 0xFFn);
        }
        FlintClientDebugger.putConstUtf8ToBuffer(txBuff, fieldInfo.name, index);
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_READ_FIELD, txBuff);
        if(!(resp && resp.responseCode === FlintDbgRespCode.DBG_RESP_OK))
            return undefined;
        const c = fieldInfo.descriptor.charAt(0);
        const isObj = c === 'L' || c === "[";
        const isU64 = (isObj && this.isSys64) || fieldInfo.descriptor === 'J' || fieldInfo.descriptor === 'D';
        const size = resp.readU32();
        const isNull = isObj && resp.getDataLength() <= 4;
        const value = isNull ? 0 : (isU64 ? resp.readU64() : resp.readU32());
        const name = fieldInfo.name;
        if(FlintClientDebugger.isPrimType(fieldInfo.descriptor))
            return new FlintVariableValue(name, fieldInfo.descriptor, value, size);
        else {
            let type = '';
            if(isObj)
                type = resp.readString();
            if(type === '')
                type = fieldInfo.descriptor;
            const reference = BigInt(value);
            const ret = new FlintVariableValue(name, type, reference, size);
            this.addToRefMap(ret);
            return ret;
        }
    }

    private async readArrayRequest(reference: bigint, index: number, length: number, arrayType: string): Promise<FlintVariableValue[] | undefined> {
        const buffLen = this.isSys64 ? 16 : 12;
        const txBuff = Buffer.alloc(buffLen);
        txBuff[0] = (length >>> 0) & 0xFF;
        txBuff[1] = (length >>> 8) & 0xFF;
        txBuff[2] = (length >>> 16) & 0xFF;
        txBuff[3] = (length >>> 24) & 0xFF;
        txBuff[4] = (index >>> 0) & 0xFF;
        txBuff[5] = (index >>> 8) & 0xFF;
        txBuff[6] = (index >>> 16) & 0xFF;
        txBuff[7] = (index >>> 24) & 0xFF;
        txBuff[8] = Number((reference >> 0n) & 0xFFn);
        txBuff[9] = Number((reference >> 8n) & 0xFFn);
        txBuff[10] = Number((reference >> 16n) & 0xFFn);
        txBuff[11] = Number((reference >> 24n) & 0xFFn);
        if (this.isSys64) {
            txBuff[12] = Number((reference >> 32n) & 0xFFn);
            txBuff[13] = Number((reference >> 40n) & 0xFFn);
            txBuff[14] = Number((reference >> 48n) & 0xFFn);
            txBuff[15] = Number((reference >> 56n) & 0xFFn);
        }
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_READ_ARRAY, txBuff);
        if(!(resp && resp.responseCode === FlintDbgRespCode.DBG_RESP_OK))
            return undefined;
        const compSize = this.getComponentSize(arrayType);
        const compType = arrayType.substring(1);
        const actualLength = resp.getDataLength() / compSize;
        const ret: FlintVariableValue[] = [];
        if (FlintClientDebugger.isPrimType(compType)) {
            if(compSize === 1) {
                for(let i = 0; i < actualLength; i++) {
                    const name = '[' + i + ']';
                    const u8val = resp.readU8();
                    const value = (u8val & 0x80) ? -(0x80 - (u8val & 0x7F)) : u8val;
                    ret.push(new FlintVariableValue(name, compType, value, compSize));
                }
            }
            else if(compSize === 2) {
                for(let i = 0; i < actualLength; i++) {
                    const name = '[' + i + ']';
                    let value = resp.readU16();
                    if(compType === 'S' && (value & 0x8000))
                        value -= 0x10000;
                    ret.push(new FlintVariableValue(name, compType, value, compSize));
                }
            }
            else if(compSize === 4) {
                for(let i = 0; i < actualLength; i++) {
                    const name = '[' + i + ']';
                    let value = resp.readU32();
                    ret.push(new FlintVariableValue(name, compType, value, compSize));
                }
            }
            else if(compSize === 8) {
                for(let i = 0; i < actualLength; i++) {
                    const name = '[' + i + ']';
                    let value = resp.readU64();
                    ret.push(new FlintVariableValue(name, compType, value, compSize));
                }
            }
        }
        else {
            for(let i = 0; i < actualLength; i++) {
                const reference = this.isSys64 ? resp.readU64() : BigInt(resp.readU32());
                const name = '[' + i + ']';
                if(reference !== 0n) {
                    const sizeAndType = await this.readSizeAndTypeRequest(reference);
                    if(sizeAndType === undefined)
                        return undefined;
                    const size = sizeAndType[0];
                    const type = sizeAndType[1];
                    const item = new FlintVariableValue(name, type, reference, size);
                    this.addToRefMap(item);
                    ret.push(item);
                }
                else
                    ret.push(new FlintVariableValue(name, arrayType.substring(1), reference, this.isSys64 ? 8 : 4));
            }
        }
        return ret;
    }

    private async readVariableRequest(reference: bigint): Promise<FlintVariableValue[] | undefined> {
        if(!this.variableReferenceMap.has(reference))
            return undefined;
        const valueInfo = this.variableReferenceMap.get(reference);
        if(valueInfo === undefined)
            return undefined;
        if(FlintClientDebugger.isPrimType(valueInfo.type))
            return undefined;
        if(valueInfo.variable === undefined) {
            if(!FlintClientDebugger.isArrayType(valueInfo.type)) {
                const clsName = FlintClientDebugger.getSimpleNames(valueInfo.type)[0];
                const clsLoader = FlintClassLoader.load(clsName);
                const fieldInfos = clsLoader.getFieldList(true);
                if(!fieldInfos)
                    return undefined;
                const filedValues: FlintVariableValue[] = [];
                for(let i = 0; i < fieldInfos.length; i++) {
                    if(fieldInfos[i].accessFlag & FlintFieldInfo.FIELD_STATIC)
                        continue;
                    const result = await this.readFieldRequest(reference, fieldInfos[i]);
                    if(result === undefined) {
                        const name = fieldInfos[i].name;
                        const descriptor = fieldInfos[i].descriptor;
                        filedValues.push(new FlintVariableValue(name, descriptor, undefined, 0));
                    }
                    else
                        filedValues.push(result);
                }
                valueInfo.variable = filedValues;
            }
            else {
                const length = valueInfo.size / this.getComponentSize(valueInfo.type);
                const result = await this.readArrayRequest(reference, 0, length, valueInfo.type);
                if(result === undefined)
                    return undefined;
                valueInfo.variable = result;
            }
        }
        return valueInfo.variable;
    }

    private async readSizeAndTypeRequest(reference: bigint): Promise<[number, string] | undefined> {
        const txBuff = Buffer.alloc(this.isSys64 ? 8 : 4);
        txBuff[0] = Number((reference >> 0n) & 0xFFn);
        txBuff[1] = Number((reference >> 8n) & 0xFFn);
        txBuff[2] = Number((reference >> 16n) & 0xFFn);
        txBuff[3] = Number((reference >> 24n) & 0xFFn);
        if (this.isSys64) {
            txBuff[4] = Number((reference >> 32n) & 0xFFn);
            txBuff[5] = Number((reference >> 40n) & 0xFFn);
            txBuff[6] = Number((reference >> 48n) & 0xFFn);
            txBuff[7] = Number((reference >> 56n) & 0xFFn);
        }
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_READ_SIZE_AND_TYPE, txBuff);
        if(!(resp && resp.responseCode === FlintDbgRespCode.DBG_RESP_OK))
            return undefined;
        const size = resp.readU32();
        const typeName = resp.readString();
        return [size, typeName];
    }

    private async readStringValue(strRef: bigint, isStringBuilder: boolean): Promise<string | undefined> {
        const strValueInfo = this.variableReferenceMap.get(strRef) as FlintVariableValue;
        const fields = (strValueInfo.variable !== undefined) ? strValueInfo.variable : await this.readVariableRequest(strRef);
        const coder = fields?.find((variable) => variable.name === 'coder');
        const value = fields?.find((variable) => variable.name === 'value');
        if(coder === undefined || value === undefined)
            return undefined;
        const array = value.value ? await this.readArrayRequest(BigInt(value.value), 0, value.size, value.type) : undefined;
        if(array === undefined)
            return undefined;
        let count: number | undefined;
        if(isStringBuilder) {
            const tmp = await this.readFieldRequest(strRef, new FlintFieldInfo('count', 'I', 0));
            if(tmp === undefined)
                return undefined;
            count = (tmp.value as number) << (coder.value as number);
        }
        else
            count = array.length;
        if(count === undefined)
            return undefined;
        const byteArray: number[] = [];
        if(coder.value === 0) {
            for(let i = 0; i < count; i++)
                byteArray.push((array[i].value as number) & 0xFF);
        }
        else for(let i = 0; i < count; i += 2) {
            const low = (array[i + 0].value as number) & 0xFF;
            const hight = (array[i + 1].value as number) & 0xFF;
            byteArray.push(low | (hight << 8));
        }
        return String.fromCharCode(...byteArray);
    }

    private async checkAndReadString(reference: bigint, typeName: string): Promise<string | undefined> {
        if(reference && !FlintClientDebugger.isPrimType(typeName) && !FlintClientDebugger.isArrayType(typeName)) {
            const className = FlintClientDebugger.getSimpleNames(typeName)[0];
            const classLoader = FlintClassLoader.load(className);
            let str: string | undefined = undefined;
            if(classLoader.isClassOf('java/lang/String'))
                str = await this.readStringValue(reference, false);
            else if(classLoader.isClassOf('java/lang/AbstractStringBuilder'))
                str = await this.readStringValue(reference, true);
            if(str != undefined) {
                let value = str.replace(/\"/g, '\\\"');
                value = str.replace(/\\/g, '\\\\');
                value = '"' + value + '"';
                return value;
            }
        }
        return undefined;
    }

    private async readBigIntegerValue(bigintRef: bigint, bitLimited: number): Promise<bigint | undefined> {
        const bigintInfo = this.variableReferenceMap.get(bigintRef) as FlintVariableValue;
        const fields = (bigintInfo.variable !== undefined) ? bigintInfo.variable : await this.readVariableRequest(bigintRef);
        const signum = fields?.find((variable) => variable.name === 'signum');
        if(signum === undefined)
            return undefined;
        if(signum.value === 0)
            return 0n;
        const mag = fields?.find((variable) => variable.name === 'mag');
        if(mag === undefined)
            return undefined;
        if((mag.size * 8) > bitLimited)
            return undefined;
        const array = mag.value ? await this.readArrayRequest(BigInt(mag.value), 0, mag.size / 4, mag.type) : undefined;
        if(array === undefined)
            return undefined;
        let ret = 0n;
        for(let i = 0; i < array.length; i++) {
            ret <<= 32n;
            ret |= BigInt(array[i].value as number) & 0xFFFFFFFFn;
        }
        if((signum.value as number) < 0)
            ret = -ret;
        return ret;
    }

    private async checkAndReadBigInteger(reference: bigint, typeName: string): Promise<bigint | undefined> {
        if(reference && !FlintClientDebugger.isPrimType(typeName) && !FlintClientDebugger.isArrayType(typeName)) {
            const className = FlintClientDebugger.getSimpleNames(typeName)[0];
            if(className === 'java/math/BigInteger')
                return await this.readBigIntegerValue(reference, 8192);
        }
        return undefined;
    }

    private async openFileRequest(fileName: string, mode: FlintFileMode, timeout: number): Promise<boolean> {
        fileName = fileName.replace(/\\/g, '/');
        const txBuff = Buffer.alloc(6 + fileName.length);
        txBuff[0] = mode;
        FlintClientDebugger.putConstUtf8ToBuffer(txBuff, fileName, 1);
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_OPEN_FILE, txBuff, timeout);
        return resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK;
    }

    private async seekFileRequest(offset: number, timeout: number = FlintClientDebugger.TCP_TIMEOUT_DEFAULT): Promise<boolean> {
        const txBuff = Buffer.alloc(4);
        txBuff[0] = (offset >>> 0) & 0xFF;
        txBuff[1] = (offset >>> 8) & 0xFF;
        txBuff[2] = (offset >>> 16) & 0xFF;
        txBuff[3] = (offset >>> 24) & 0xFF;
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_SEEK_FILE, txBuff, timeout);
        return resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK;
    }

    private async writeFileRequest(data: Buffer, offset: number, length: number, timeout: number): Promise<boolean> {
        const ret = Buffer.alloc(length);
        data.copy(ret, 0, offset, offset + length);
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_WRITE_FILE, ret, timeout);
        return resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK;
    }

    private async closeFileRequest(timeout: number): Promise<boolean> {
        const resp = await this.sendCmd(FlintDbgCmd.DBG_CMD_CLOSE_FILE, undefined, timeout);
        return resp?.responseCode === FlintDbgRespCode.DBG_RESP_OK;
    }

    public async installFile(filePath: string, fileName: string, progressChanged?: (progress: number, total: number) => void): Promise<boolean> {
        try {
            const tryMax = 3;
            const data = fs.readFileSync(filePath, undefined);
            for(let i = 0; i < tryMax; i++) {
                if(await this.openFileRequest(fileName, FlintFileMode.FILE_CREATE_ALWAYS | FlintFileMode.FILE_WRITE, 1000))
                    break;
                if((i + 1) === tryMax)
                    return false;
            }
            let offset = 0;
            const blockSize = 512;
            let remainingSize = data.length - offset;
            while(remainingSize) {
                const length = (blockSize < remainingSize) ? blockSize : remainingSize;
                for(let i = 0; i < tryMax; i++) {
                    let ret: boolean = true;
                    if(i > 0)
                        ret = await this.seekFileRequest(offset);
                    if(ret && await this.writeFileRequest(data, offset, length, 1000))
                        break;
                    if((i + 1) === tryMax)
                        return false;
                }
                offset += length;
                if(progressChanged)
                    progressChanged(offset, data.length);
                remainingSize = data.length - offset;
            }
            for(let i = 0; i < tryMax; i++) {
                if(await this.closeFileRequest(1000)) {
                    if(progressChanged)
                        progressChanged(data.length, data.length);
                    return true;
                }
            }
            return false;
        }
        catch {
            return false;
        }
    }

    public disconnect() {
        this.currentStackFrames = undefined;
        this.currentStatus = FlintClientDebugger.DBG_STATUS_STOP;
        if(this.requestConsoleTask) {
            clearTimeout(this.requestConsoleTask);
            this.requestConsoleTask = undefined;
        }
        if(this.requestStatusTask) {
            clearTimeout(this.requestStatusTask);
            this.requestStatusTask = undefined;
        }
        this.client.disconnect();
    }
}
